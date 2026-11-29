import { createClient, type SupabaseClient } from '@supabase/supabase-js';
import { createHash } from 'node:crypto';

export type SubjectCategory = 'compulsory' | 'optional';

// ===========================================================================
// Release 3: the relational rows are the source of truth for STRUCTURE.
//
// Before this, a class, stream, subject, student or assessment lived inside the
// ~900 KB `classes` jsonb of the single public.school_state row, under one
// school-wide revision. Any structural edit re-read and rewrote that whole row,
// and any two structural edits anywhere collided: the loser was refused and had
// to reload and retype. Marks were already one row each (Release 2); structure
// was not.
//
// Now:
//   * a read is one call to public.structure_snapshot() which returns the whole
//     structure as one jsonb value (one round trip, no db-max-rows truncation),
//     and the marks come from public.assessment_scores_overlay();
//   * a write is a diff against the rows plus one call to
//     public.apply_structure_rows(), which upserts only the rows that differ and
//     deletes only the ids that are gone, each behind a per-row revision check;
//   * the blob's classes column is not read and not written here at all. Once
//     008's STEP 6 has run it holds nothing, and the small columns that are
//     still its business (teachers, catalog, academic_years) are read and
//     written on their own, so renaming a teacher no longer ships a megabyte.
//
// What a structural save now reports instead of "the whole save was refused":
// the entities it could not write because someone else changed them since this
// tab loaded. Everything else in the same save still lands.
// ===========================================================================

function getSupabaseAdmin(): SupabaseClient {
  const url = process.env.NEXT_PUBLIC_SUPABASE_URL;
  const serviceRoleKey = process.env.SUPABASE_SERVICE_ROLE_KEY;
  if (!url || !serviceRoleKey) {
    throw new Error('Supabase server credentials are missing. Configure NEXT_PUBLIC_SUPABASE_URL and SUPABASE_SERVICE_ROLE_KEY in Vercel Environment Variables, then redeploy.');
  }
  return createClient(url, serviceRoleKey, {
    auth: { autoRefreshToken: false, persistSession: false },
  });
}

// The same id formula public.blob_stable_id() uses, byte for byte, for a value
// the rows have no id of their own for. The client identifies classes, streams
// and subjects by name only, so their ids have to be derived from those names -
// and derived the same way 003 derived them when it seeded the rows, or the next
// read would not recognise what this write created.
//
// Deriving rather than allocating also means two tabs that create the same new
// class at the same moment produce the same id and collide on the primary key,
// where ON CONFLICT DO UPDATE resolves it, instead of on the (name, level) index
// where the save would simply fail.
function stableId(prefix: string, value: string) {
  const hex = createHash('sha256').update(`${prefix}:${value}`).digest('hex').slice(0, 32);
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-5${hex.slice(13, 16)}-8${hex.slice(17, 20)}-${hex.slice(20)}`;
}

type Row = Record<string, any>;

const STRUCTURE_TABLES = ['classes', 'streams', 'subjects', 'stream_subjects', 'students', 'assessments'] as const;
type StructureTable = (typeof STRUCTURE_TABLES)[number];

// What public.structure_snapshot() returns: the school in display order.
type StructureSnapshot = { revision: number } & Record<StructureTable, Row[]>;

// The whole of one structural save. `rows` holds only the rows that actually
// differ from what is stored - the function stamps structure_revision on every
// row it is handed, so sending the unchanged ones would make every other tab's
// next save report a conflict for rows nobody touched.
type StructurePlan = {
  rows: Record<StructureTable, Row[]>;
  deletes: Record<StructureTable, string[]>;
  renames: Array<{ level: 'O' | 'A'; from: string; to: string }>;
  labels: Map<string, string>;
};

// The columns public.apply_structure_rows() writes, and therefore the columns a
// diff has to look at. structure_revision and updated_at are deliberately absent:
// they are the function's business, not the payload's.
const WRITE_COLUMNS: Record<StructureTable, string[]> = {
  classes: ['name', 'level', 'position'],
  streams: ['class_id', 'name', 'teacher_ref', 'position'],
  subjects: ['name', 'level', 'category', 'position'],
  stream_subjects: ['stream_id', 'subject_id', 'teacher_ref', 'initials', 'category', 'papers', 'position'],
  students: ['stream_id', 'student_id', 'first_name', 'second_name', 'other_names', 'gender', 'subjects', 'optional_subjects', 'blob_id', 'position'],
  assessments: ['class_id', 'name', 'date', 'max_score', 'academic_year_id', 'term_id', 'academic_year_ref', 'term_ref', 'blob_id', 'position'],
};

function emptyTables<T>(make: () => T): Record<StructureTable, T> {
  return {
    classes: make(),
    streams: make(),
    subjects: make(),
    stream_subjects: make(),
    students: make(),
    assessments: make(),
  };
}

function textOrNull(value: unknown): string | null {
  if (value === null || value === undefined) return null;
  const text = String(value);
  return text === '' ? null : text;
}

function stringArray(value: unknown): string[] {
  return Array.isArray(value) ? value.filter((entry) => entry !== null && entry !== undefined).map(String) : [];
}

function nameOf(entry: unknown): string {
  if (typeof entry === 'string') return entry;
  if (entry && typeof entry === 'object') {
    const name = (entry as { name?: unknown }).name;
    if (name !== undefined && name !== null) return String(name);
  }
  return '';
}

function pairKey(first: unknown, second: unknown): string {
  return `${String(first ?? '')}\u0000${String(second ?? '')}`;
}

function indexById(rows: Row[]): Map<string, Row> {
  return new Map(rows.map((row) => [String(row.id), row]));
}

// Rows arrive already ordered by public.structure_snapshot() (parent, then
// position, then the natural key), so grouping preserves display order and
// nothing here has to sort.
function groupBy(rows: Row[], column: string): Map<string, Row[]> {
  const grouped = new Map<string, Row[]>();
  rows.forEach((row) => {
    const key = String(row[column] ?? '');
    const list = grouped.get(key);
    if (list) list.push(row);
    else grouped.set(key, [row]);
  });
  return grouped;
}

async function readStructureSnapshot(): Promise<StructureSnapshot> {
  const { data, error } = await getSupabaseAdmin().rpc('structure_snapshot');
  if (error) throw new Error(`Structure read failed: ${error.message}`);
  const value = (data && typeof data === 'object' ? data : {}) as Record<string, unknown>;
  const rowsOf = (table: StructureTable): Row[] => (Array.isArray(value[table]) ? value[table] as Row[] : []);
  const revision = Number(value.revision);
  return {
    revision: Number.isFinite(revision) ? revision : 0,
    classes: rowsOf('classes'),
    streams: rowsOf('streams'),
    subjects: rowsOf('subjects'),
    stream_subjects: rowsOf('stream_subjects'),
    students: rowsOf('students'),
    assessments: rowsOf('assessments'),
  };
}

// ---------------------------------------------------------------------------
// Read: rows back into the shape the browser works in.
//
// The browser contract is narrower than the tables. Classes, streams and
// subjects have no id in it - they are identified by name - so the row ids stay
// server-side. Students and assessments DO carry the id the browser gave them,
// which is students.blob_id / assessments.blob_id, and the id is what mark
// writing resolves against later, so it has to come back unchanged.
//
// teacher_ref / academic_year_ref / term_ref are the columns 008 added for
// exactly this: the seeded schema could only hold a UUID teacher or a UUID year,
// and the browser uses neither. A row that has no ref (the blob never carried
// one) falls back to whatever the row does have rather than dropping the value.
//
// `includeStudents: false` is the scoped read a page opts into when it only
// needs one class's students (which it then fetches on its own - see
// class_students()). The students block is ~0.80 MB of the ~1.4 MB a full read
// costs, and it is 1800 people the dashboard counts and the report pages look
// one of up; a page showing one class does not need them.
//
// Those classes are then marked `studentsLoaded: false`, and that mark is what
// keeps the read honest: the write path only infers "this student is gone" from
// a class whose student list was actually sent. Without it, saving anything
// from a page holding an empty list would delete every student in the school.
// ---------------------------------------------------------------------------
// One student row as the browser holds it. `blob_id` is the id the browser gave
// the student, and it is what a mark is attached to later, so it is the id that
// has to come back out.
function toStudent(row: Row) {
  return {
    id: row.blob_id || row.id,
    studentID: row.student_id || '',
    firstName: row.first_name || '',
    secondName: row.second_name || '',
    otherNames: row.other_names || '',
    gender: row.gender === 'Female' ? 'Female' : 'Male',
    subjects: Array.isArray(row.subjects) ? row.subjects : [],
    optionalSubjects: Array.isArray(row.optional_subjects) ? row.optional_subjects : [],
  };
}

function buildClasses(snapshot: StructureSnapshot, includeStudents = true): any[] {
  const subjectsById = indexById(snapshot.subjects);
  const studentsByStream = includeStudents ? groupBy(snapshot.students, 'stream_id') : new Map<string, Row[]>();
  const linksByStream = groupBy(snapshot.stream_subjects, 'stream_id');
  const streamsByClass = groupBy(snapshot.streams, 'class_id');
  const assessmentsByClass = groupBy(snapshot.assessments, 'class_id');

  return snapshot.classes.map((classRow) => {
    const streams = (streamsByClass.get(String(classRow.id)) || []).map((stream) => {
      const subjects: any[] = [];
      (linksByStream.get(String(stream.id)) || []).forEach((link) => {
        const subject = subjectsById.get(String(link.subject_id));
        if (!subject) return;
        const linkCategory = link.category === 'compulsory' || link.category === 'optional' ? link.category : undefined;
        const subjectCategory = subject.category === 'compulsory' || subject.category === 'optional' ? subject.category : undefined;
        subjects.push({
          name: subject.name,
          teacherId: link.teacher_ref || undefined,
          initials: link.initials || undefined,
          category: linkCategory || subjectCategory,
          papers: Array.isArray(link.papers) && link.papers.length > 0 ? link.papers : undefined,
        });
      });

      const students = (studentsByStream.get(String(stream.id)) || []).map(toStudent);

      return {
        name: stream.name,
        classTeacherId: stream.teacher_ref || undefined,
        subjects,
        students,
      };
    });

    const assessments = (assessmentsByClass.get(String(classRow.id)) || []).map((assessment) => ({
      id: assessment.blob_id || assessment.id,
      name: assessment.name,
      date: assessment.date || undefined,
      maxScore: assessment.max_score === null || assessment.max_score === undefined ? undefined : Number(assessment.max_score),
      academicYearId: assessment.academic_year_ref || assessment.academic_year_id || '',
      termId: assessment.term_ref || assessment.term_id || '',
      scores: {} as Record<string, number | null>,
      subjectScores: {} as Record<string, Record<string, number | null>>,
      paperScores: {} as Record<string, Record<string, Record<string, number | null>>>,
    }));

    return {
      name: classRow.name,
      level: classRow.level === 'A' ? 'A' : 'O',
      streams,
      assessments,
      // Absent means "these students are all of them". `false` means the lists
      // above are empty because this read did not fetch them, which is a
      // different statement, and the only one a save may not act on.
      ...(includeStudents ? {} : { studentsLoaded: false }),
    };
  });
}

// The marks of every assessment, keyed by the blob ids the browser already
// holds. Shape is fixed by 006_scores_read_overlay.sql.
type ScoresOverlay = Record<string, {
  general?: Record<string, number | null>;
  subjects?: Record<string, Record<string, number | null>>;
  papers?: Record<string, Record<string, Record<string, number | null>>>;
}>;

// Read the marks out of public.scores.
//
// One RPC rather than a select, because the function returns the whole set as a
// single jsonb value: PostgREST caps a response at db-max-rows (1000 by default)
// and there are ~31553 marks, so a table select would come back truncated
// without saying so.
//
// A failure here is logged and swallowed. Throwing would take down
// /api/classes and /api/assessments - the class list, the student list and every
// report - over the marks. Swallowing means the structure comes back with empty
// marksheets, which is visible rather than destructive, and it also covers the
// window after 006 runs and before PostgREST has reloaded its schema cache.
async function readScoresOverlay(): Promise<ScoresOverlay> {
  try {
    const { data, error } = await getSupabaseAdmin().rpc('assessment_scores_overlay');
    if (error) throw new Error(error.message);
    return (data && typeof data === 'object' ? data : {}) as ScoresOverlay;
  } catch (error) {
    console.error('Score overlay read failed (the structure is served with empty marksheets):', error);
    return {};
  }
}

// Put the rows' marks into the structure the rows' read built.
//
// The row always wins, including when it holds NULL: a cleared mark is a row
// with a null score, and that null has to reach the client to clear a local
// value rather than silently falling back to it.
function applyScoresOverlay(classes: any[], overlay: ScoresOverlay): any[] {
  if (classes.length === 0) return classes;

  return classes.map((classItem: any) => {
    if (!Array.isArray(classItem?.assessments)) return classItem;
    return {
      ...classItem,
      assessments: classItem.assessments.map((assessment: any) => {
        const marks = overlay?.[assessment?.id];
        if (!marks) return assessment;

        const scores = { ...(assessment.scores || {}) };
        Object.entries(marks.general || {}).forEach(([studentId, score]) => {
          scores[studentId] = score;
        });

        const subjectScores = { ...(assessment.subjectScores || {}) };
        Object.entries(marks.subjects || {}).forEach(([subjectName, innerMarks]) => {
          subjectScores[subjectName] = { ...(subjectScores[subjectName] || {}), ...innerMarks };
        });

        const paperScores = { ...(assessment.paperScores || {}) };
        Object.entries(marks.papers || {}).forEach(([subjectName, papers]) => {
          const mergedPapers = { ...(paperScores[subjectName] || {}) };
          Object.entries(papers || {}).forEach(([paperName, innerMarks]) => {
            mergedPapers[paperName] = { ...(mergedPapers[paperName] || {}), ...innerMarks };
          });
          paperScores[subjectName] = mergedPapers;
        });

        return { ...assessment, scores, subjectScores, paperScores };
      }),
    };
  });
}

// The revision is returned with the classes so the browser can name the copy it
// built its edits from and send that back on the next save. Without it a client
// has no way to tell the server which version of the school it is editing.
export async function serializeClassesWithRevision(options?: { includeStudents?: boolean }): Promise<{ revision: number; classes: unknown[] }> {
  const [snapshot, overlay] = await Promise.all([readStructureSnapshot(), readScoresOverlay()]);
  return {
    revision: snapshot.revision,
    classes: applyScoresOverlay(buildClasses(snapshot, options?.includeStudents !== false), overlay),
  };
}

export async function serializeClasses(): Promise<any[]> {
  return (await serializeClassesWithRevision()).classes;
}

// One class's students, by the names the browser knows it by.
//
// A class has no id in the browser contract - the page reaches it by (level,
// name) out of the class list it holds, and a name is only unique within a
// level - so those two are the key here as well.
//
// This is the other half of a scoped read: the page holds the school without
// any students and asks for the one class it is showing. That is ~27 KB instead
// of the ~0.80 MB the whole students block costs, and it is re-fetched per
// class the page moves to rather than as part of the structure.
export async function getClassStudents(
  level: string,
  className: string,
  streamName?: string
): Promise<Record<string, any[]>> {
  const { data, error } = await getSupabaseAdmin().rpc('class_students', {
    p_level: level,
    p_class: className,
    p_stream: streamName ?? null,
  });
  if (error) throw new Error(`Student read failed: ${error.message}`);

  const value = (data && typeof data === 'object' ? data : {}) as Record<string, unknown>;
  const byStream: Record<string, any[]> = {};
  Object.entries(value).forEach(([stream, rows]) => {
    byStream[stream] = Array.isArray(rows) ? rows.map(toStudent) : [];
  });
  return byStream;
}

// The header search, served from the rows.
//
// It used to be a filter over every student the tab was holding, which only
// worked while every tab held all 1800 of them. That is the assumption the
// scoped read gives up, so the search has to ask the database instead.
export async function searchStudents(query: string, limit = 10): Promise<any[]> {
  const { data, error } = await getSupabaseAdmin().rpc('search_students', {
    p_query: query,
    p_limit: limit,
  });
  if (error) throw new Error(`Student search failed: ${error.message}`);
  return Array.isArray(data) ? data : [];
}

// The two counters, and nothing else.
//
// The browser cannot usefully poll the school itself: one read is ~1.4 MB, so a
// tab polling it every five minutes spends ~17 MB an hour to be told nothing has
// changed, which is what a 40-teacher school turns into ~114 GB a month. This is
// ~120 bytes and two primary-key lookups, so the poll can be frequent and cheap
// and the expensive read can happen only when a counter actually moves.
//
// Both are reported because they move independently - a structural save moves
// `structure`, a teacher or catalog save moves `blob` - and a client told about
// only one of them would never notice the other.
//
// `structure` is null before migration 008 has run. That is returned as null
// rather than 0 so the caller can tell "no counter yet" from "revision zero".
export type Revisions = { structure: number | null; blob: number | null };

export async function getRevisions(): Promise<Revisions> {
  const { data, error } = await getSupabaseAdmin().rpc('school_revisions');
  if (error) throw new Error(`Revision read failed: ${error.message}`);

  const value = (data && typeof data === 'object' ? data : {}) as Record<string, unknown>;
  const counter = (raw: unknown): number | null => {
    // Null has to be checked before the conversion: Number(null) is 0, which
    // would report "no counter yet" as the revision zero.
    if (raw === null || raw === undefined) return null;
    const parsed = Number(raw);
    return Number.isFinite(parsed) ? parsed : null;
  };
  return { structure: counter(value.structure), blob: counter(value.blob) };
}

// ---------------------------------------------------------------------------
// Write: work out what changed, then let the database apply it.
// ---------------------------------------------------------------------------

// Turn the browser's whole structure into the six lists of rows it describes,
// resolving each entity to the row that already holds it (or to the id the seed
// would have given it), and collect the ids that are gone.
//
// Ids are looked up before being derived on purpose: for a student or an
// assessment the browser's id is the blob_id, which may sit on a row whose own
// id the seed computed from a different formula, and for anything else the
// (name / level / parent) match is a fact rather than a guess.
function planStructureWrite(snapshot: StructureSnapshot, classes: any[]): StructurePlan {
  const rows = emptyTables<Row[]>(() => []);
  const deletes = emptyTables<string[]>(() => []);
  const labels = new Map<string, string>();

  const currentClasses = indexById(snapshot.classes);
  const currentStreams = indexById(snapshot.streams);
  const currentSubjects = indexById(snapshot.subjects);
  const currentStreamSubjects = indexById(snapshot.stream_subjects);
  const currentStudents = indexById(snapshot.students);
  const currentAssessments = indexById(snapshot.assessments);

  // Whatever cannot be named in a conflict message is not worth reporting, so
  // every stored row gets a label too - a refused DELETE names a row that never
  // appeared in the payload.
  const classNamesById = new Map(snapshot.classes.map((row) => [String(row.id), String(row.name ?? '')]));
  const subjectNamesById = new Map(snapshot.subjects.map((row) => [String(row.id), String(row.name ?? '')]));
  snapshot.classes.forEach((row) => labels.set(String(row.id), `class "${row.name}"`));
  snapshot.streams.forEach((row) => labels.set(String(row.id), `stream "${classNamesById.get(String(row.class_id)) ?? ''} ${row.name}"`.replace('""', '"')));
  snapshot.subjects.forEach((row) => labels.set(String(row.id), `subject "${row.name}" (${row.level})`));
  snapshot.stream_subjects.forEach((row) => labels.set(String(row.id), `subject "${subjectNamesById.get(String(row.subject_id)) ?? ''}"`));
  snapshot.students.forEach((row) => labels.set(String(row.id), `student "${`${row.first_name ?? ''} ${row.second_name ?? ''}`.trim()}"`));
  snapshot.assessments.forEach((row) => labels.set(String(row.id), `assessment "${row.name}"`));

  const classByKey = new Map<string, Row>();
  snapshot.classes.forEach((row) => classByKey.set(pairKey(row.name, row.level), row));
  const streamByKey = new Map<string, Row>();
  snapshot.streams.forEach((row) => streamByKey.set(pairKey(row.class_id, row.name), row));
  const subjectByKey = new Map<string, Row>();
  snapshot.subjects.forEach((row) => subjectByKey.set(pairKey(row.level, row.name), row));
  const streamSubjectByKey = new Map<string, Row>();
  snapshot.stream_subjects.forEach((row) => streamSubjectByKey.set(pairKey(row.stream_id, row.subject_id), row));
  const studentByBlobId = new Map<string, Row>();
  snapshot.students.forEach((row) => { if (row.blob_id) studentByBlobId.set(String(row.blob_id), row); });
  const assessmentByBlobId = new Map<string, Row>();
  snapshot.assessments.forEach((row) => { if (row.blob_id) assessmentByBlobId.set(String(row.blob_id), row); });

  // Classes whose student lists this payload is not the whole story for. A
  // class read without its students says so (studentsLoaded: false), and the
  // delete step below leaves those students alone: "not in the list I was sent"
  // is not the same as "deleted" when the list was never sent. Nothing else
  // changes - a class that was removed from the payload, or a stream removed
  // from a class that did carry its students, still takes them with it.
  const incompleteClassIds = new Set<string>();

  // For the subject-rename check at the end: what each stream's subject list
  // looks like now, and what this payload says it should look like.
  const storedNamesByStream = new Map<string, string[]>();
  groupBy(snapshot.stream_subjects, 'stream_id').forEach((links, streamId) => {
    storedNamesByStream.set(streamId, links.map((link) => subjectNamesById.get(String(link.subject_id)) ?? ''));
  });
  const desiredNamesByStream = new Map<string, string[]>();
  const streamLevels = new Map<string, 'O' | 'A'>();

  (Array.isArray(classes) ? classes : []).forEach((classItem) => {
    if (!classItem || typeof classItem !== 'object') return;

    const level: 'O' | 'A' = classItem.level === 'A' ? 'A' : 'O';
    const name = String(classItem.name ?? 'Unnamed');
    const storedClass = classByKey.get(pairKey(name, level));
    const classId = storedClass ? String(storedClass.id) : stableId('class', `${name}:${level}`);

    rows.classes.push({ id: classId, name, level, position: rows.classes.length });
    labels.set(classId, `class "${name}"`);
    if (classItem.studentsLoaded === false) incompleteClassIds.add(classId);

    (Array.isArray(classItem.streams) ? classItem.streams : []).forEach((stream: any, streamIndex: number) => {
      if (!stream || typeof stream !== 'object') return;

      const streamName = String(stream.name ?? 'A');
      const storedStream = streamByKey.get(pairKey(classId, streamName));
      const streamId = storedStream ? String(storedStream.id) : stableId('stream', `${classId}:${streamName}`);

      rows.streams.push({
        id: streamId,
        class_id: classId,
        name: streamName,
        teacher_ref: textOrNull(stream.classTeacherId),
        position: streamIndex,
      });
      labels.set(streamId, `stream "${name} ${streamName}"`);
      streamLevels.set(streamId, level);
      desiredNamesByStream.set(streamId, []);

      (Array.isArray(stream.subjects) ? stream.subjects : []).forEach((entry: any, subjectIndex: number) => {
        const subjectName = nameOf(entry);
        if (!subjectName) return;

        desiredNamesByStream.get(streamId)!.push(subjectName);

        const storedSubject = subjectByKey.get(pairKey(level, subjectName));
        const subjectId = storedSubject ? String(storedSubject.id) : stableId('subject', `${level}:${subjectName}`);
        const entryCategory = entry && typeof entry === 'object' && (entry.category === 'compulsory' || entry.category === 'optional')
          ? entry.category as SubjectCategory
          : undefined;
        // A missing category is not "no category": the client leaves it out so
        // the catalog decides, and writing null here would throw away the value
        // the row already carries.
        const storedSubjectCategory = storedSubject && (storedSubject.category === 'compulsory' || storedSubject.category === 'optional')
          ? storedSubject.category as SubjectCategory
          : undefined;

        rows.subjects.push({
          id: subjectId,
          name: subjectName,
          level,
          category: entryCategory || storedSubjectCategory || null,
          position: subjectIndex,
        });
        labels.set(subjectId, `subject "${subjectName}" (${level})`);

        const storedLink = streamSubjectByKey.get(pairKey(streamId, subjectId));
        const linkId = storedLink ? String(storedLink.id) : stableId('stream-subject', `${streamId}:${subjectId}`);
        rows.stream_subjects.push({
          id: linkId,
          stream_id: streamId,
          subject_id: subjectId,
          teacher_ref: textOrNull(entry && typeof entry === 'object' ? entry.teacherId : undefined),
          initials: textOrNull(entry && typeof entry === 'object' ? entry.initials : undefined),
          category: entryCategory || null,
          papers: entry && typeof entry === 'object' ? stringArray(entry.papers) : [],
          position: subjectIndex,
        });
        labels.set(linkId, `subject "${subjectName}" in "${name} ${streamName}"`);
      });

      (Array.isArray(stream.students) ? stream.students : []).forEach((student: any, studentIndex: number) => {
        if (!student || typeof student !== 'object') return;

        const clientId = student.id === undefined || student.id === null ? '' : String(student.id);
        // A row the seed could not give a blob_id to is reachable by its own id,
        // which is what the read handed the browser for it.
        const storedStudent = (clientId && studentByBlobId.get(clientId)) || (clientId && currentStudents.get(clientId)) || undefined;
        const studentId = storedStudent
          ? String(storedStudent.id)
          : stableId('student', `${streamId}:${student.studentID ?? ''}:${student.firstName ?? ''}:${student.secondName ?? ''}`);

        rows.students.push({
          id: studentId,
          stream_id: streamId,
          student_id: String(student.studentID ?? ''),
          first_name: String(student.firstName ?? ''),
          second_name: String(student.secondName ?? ''),
          other_names: textOrNull(student.otherNames),
          gender: student.gender === 'Female' ? 'Female' : 'Male',
          subjects: stringArray(student.subjects),
          optional_subjects: stringArray(student.optionalSubjects),
          blob_id: storedStudent && storedStudent.blob_id ? String(storedStudent.blob_id) : (clientId || null),
          position: studentIndex,
        });
        labels.set(studentId, `student "${`${student.firstName ?? ''} ${student.secondName ?? ''}`.trim()}"`);
      });
    });

    (Array.isArray(classItem.assessments) ? classItem.assessments : []).forEach((assessment: any, assessmentIndex: number) => {
      if (!assessment || typeof assessment !== 'object') return;

      const clientId = assessment.id === undefined || assessment.id === null ? '' : String(assessment.id);
      const storedAssessment = (clientId && assessmentByBlobId.get(clientId)) || (clientId && currentAssessments.get(clientId)) || undefined;
      const date = assessment.date ? String(assessment.date) : '';
      const assessmentId = storedAssessment
        ? String(storedAssessment.id)
        : stableId('assessment', `${classId}:${assessment.name ?? ''}:${date}`);

      rows.assessments.push({
        id: assessmentId,
        class_id: classId,
        name: String(assessment.name ?? 'Assessment'),
        date: date || null,
        max_score: typeof assessment.maxScore === 'number' ? assessment.maxScore : null,
        // The UUID columns 003 filled are carried through untouched: they point
        // at academic_years / terms rows, and the browser's own year and term ids
        // are the text refs beside them.
        academic_year_id: storedAssessment ? storedAssessment.academic_year_id ?? null : null,
        term_id: storedAssessment ? storedAssessment.term_id ?? null : null,
        academic_year_ref: textOrNull(assessment.academicYearId),
        term_ref: textOrNull(assessment.termId),
        blob_id: storedAssessment && storedAssessment.blob_id ? String(storedAssessment.blob_id) : (clientId || null),
        position: assessmentIndex,
      });
      labels.set(assessmentId, `assessment "${assessment.name ?? ''}"`);
    });
  });

  // One row per id. A subject is a (level, name) dictionary shared by every
  // stream, so two streams naming the same subject describe the same row twice -
  // and jsonb_populate_recordset() would then try to insert it twice in one
  // statement, which PostgreSQL refuses outright.
  STRUCTURE_TABLES.forEach((table) => {
    const unique = new Map<string, Row>();
    rows[table].forEach((row) => { if (!unique.has(String(row.id))) unique.set(String(row.id), row); });
    rows[table] = Array.from(unique.values());
  });

  const current = {
    classes: currentClasses,
    streams: currentStreams,
    subjects: currentSubjects,
    stream_subjects: currentStreamSubjects,
    students: currentStudents,
    assessments: currentAssessments,
  } as Record<StructureTable, Map<string, Row>>;

  STRUCTURE_TABLES.forEach((table) => {
    const wanted = new Set(rows[table].map((row) => String(row.id)));
    // Only the rows whose stored values differ. Every row handed to the database
    // is stamped with the new revision, and a stamp is what makes another tab's
    // save of that row a conflict - so sending an unchanged row would take a row
    // nobody edited away from the other tabs.
    rows[table] = rows[table].filter((row) => {
      const stored = current[table].get(String(row.id));
      return !stored || !sameRow(table, stored, row);
    });
    deletes[table] = Array.from(current[table].keys()).filter((id) => !wanted.has(id));
  });

  // A student is only ever deleted as a consequence of a class list that did
  // not contain them, so the students of a class whose list was read without
  // them are kept. That is the whole of the guard: a student cannot be deleted
  // on their own, and a class or stream that really was removed is in
  // `incompleteClassIds` only if the payload said its students were missing -
  // and a payload that does not carry the class at all never says that.
  if (incompleteClassIds.size > 0) {
    deletes.students = deletes.students.filter((id) => {
      const student = currentStudents.get(id);
      const stream = student ? currentStreams.get(String(student.stream_id)) : undefined;
      return !stream || !incompleteClassIds.has(String(stream.class_id));
    });
  }

  const renames: StructurePlan['renames'] = [];
  const seenRenames = new Set<string>();
  desiredNamesByStream.forEach((desiredNames, streamId) => {
    const storedNames = storedNamesByStream.get(streamId);
    const level = streamLevels.get(streamId);
    if (!storedNames || !level) return;
    // A rename leaves the list the same length with exactly one slot different.
    // Anything that adds or removes a subject shows up as a length change or as
    // more than one differing slot, and is left alone.
    if (storedNames.length !== desiredNames.length) return;

    let from = '';
    let to = '';
    let differing = 0;
    for (let index = 0; index < storedNames.length; index += 1) {
      if (storedNames[index] === desiredNames[index]) continue;
      differing += 1;
      from = storedNames[index];
      to = desiredNames[index];
    }
    if (differing !== 1 || !from || !to || from === to) return;

    // public.rename_subject_scores assumes the old name is no longer in use
    // anywhere at that level - a name another stream still points at must not be
    // rewritten. The dictionary row being deleted in this same save is exactly
    // that statement.
    const storedSubject = subjectByKey.get(pairKey(level, from));
    if (!storedSubject || !deletes.subjects.includes(String(storedSubject.id))) return;

    const key = `${level}:${from}->${to}`;
    if (seenRenames.has(key)) return;
    seenRenames.add(key);
    renames.push({ level, from, to });
  });

  return { rows, deletes, renames, labels };
}

function comparableValue(column: string, value: unknown): unknown {
  if (value === null || value === undefined) return null;
  if (Array.isArray(value)) return JSON.stringify(value.map(String));
  if (column === 'date') return String(value).slice(0, 10);
  if (column === 'max_score') return Number(value);
  if (typeof value === 'number' || typeof value === 'boolean') return value;
  return String(value);
}

function sameRow(table: StructureTable, stored: Row, desired: Row): boolean {
  return WRITE_COLUMNS[table].every((column) => (
    comparableValue(column, stored[column]) === comparableValue(column, desired[column])
  ));
}

type StructureApplyResult = {
  revision: number;
  applied: Record<StructureTable, string[]>;
  deleted: Record<StructureTable, string[]>;
};

function readIdList(bucket: unknown, table: StructureTable): string[] {
  const list = bucket && typeof bucket === 'object' ? (bucket as Record<string, unknown>)[table] : undefined;
  return Array.isArray(list) ? list.map(String) : [];
}

async function applyStructureRows(plan: StructurePlan, baseRevision: number, force: boolean): Promise<StructureApplyResult> {
  const { data, error } = await getSupabaseAdmin().rpc('apply_structure_rows', {
    p_rows: plan.rows,
    p_deletes: plan.deletes,
    p_base_revision: baseRevision,
    p_force: force,
  });
  if (error) throw new Error(`Structure write failed: ${error.message}`);

  const value = (data && typeof data === 'object' ? data : {}) as Record<string, unknown>;
  const revision = Number(value.revision);
  const applied = emptyTables<string[]>(() => []);
  const deleted = emptyTables<string[]>(() => []);
  STRUCTURE_TABLES.forEach((table) => {
    applied[table] = readIdList(value.applied, table);
    deleted[table] = readIdList(value.deleted, table);
  });
  return { revision: Number.isFinite(revision) ? revision : baseRevision, applied, deleted };
}

// A subject rename is the one structural edit that has to reach public.scores.
//
// The browser identifies a subject by name, and renaming one rewrites the key in
// every assessment's subjectScores / paperScores (see updateSubjectInStream in
// app/context/SchoolDataContext.tsx). Marks are one row per mark in public.scores
// and are keyed by that name, so a rename that stopped at the structure tables
// would leave every existing mark under the old subject name - still stored,
// invisible, and resurrected into the marksheet by the overlay read.
//
// Best-effort: the structure is already saved, so a failure here is logged and
// the save still counts. What it leaves behind is the drift 006 documented, not
// a lost mark.
async function propagateSubjectRenames(renames: StructurePlan['renames']): Promise<void> {
  for (const rename of renames) {
    try {
      const { data, error } = await getSupabaseAdmin().rpc('rename_subject_scores', {
        p_level: rename.level,
        p_old: rename.from,
        p_new: rename.to,
      });
      if (error) throw new Error(error.message);
      console.log(`Renamed ${Number(data) || 0} mark rows from "${rename.from}" to "${rename.to}" at level ${rename.level}.`);
    } catch (error) {
      console.error(`Mark rename from "${rename.from}" to "${rename.to}" failed (the structure itself was saved):`, error);
    }
  }
}

export type ClassesWriteResult = {
  revision: number;
  // Entities this save could not write because someone else changed them since
  // the payload's copy was read. Everything else in the save landed. Capped and
  // summarised, because a very stale tab conflicts on a great many rows.
  conflicts: string[];
};

const MAX_CONFLICTS_REPORTED = 10;

// Write the whole classes array. The array is the desired state, so this
// reconciles the rows against it: what is missing is inserted, what differs is
// updated, what is gone is deleted - and only the entities whose stored values
// actually differ are sent.
//
// `expectedRevision` is the revision the caller's copy came from. A caller that
// does not name one (0, or a bare array from a tab running the previous client)
// has no valid base, so its updates are refused by every row's check and it is
// told to reload - which is the point: an unbased copy must not overwrite the
// school. Its inserts still land, so a first save against an empty school works.
export async function upsertClasses(classes: any[], force = false, expectedRevision?: number): Promise<ClassesWriteResult> {
  const next = Array.isArray(classes) ? classes : [];
  const snapshot = await readStructureSnapshot();

  // An empty payload against a school that has something is a caller that has
  // not loaded yet - a tab holding an empty cache, or one whose first GET has
  // not returned - not a deliberate "delete the school". DELETE /api/classes and
  // restore-from-backup pass force to say they mean it.
  if (!force && next.length === 0 && snapshot.classes.length > 0) {
    return { revision: snapshot.revision, conflicts: [] };
  }

  const plan = planStructureWrite(snapshot, next);
  const nothingToDo = STRUCTURE_TABLES.every((table) => plan.rows[table].length === 0 && plan.deletes[table].length === 0);
  // A save that changes nothing must not move the revision on: the counter is
  // what every open tab names as its base, and bumping it for no reason would
  // make their next save look out of date.
  if (nothingToDo) return { revision: snapshot.revision, conflicts: [] };

  const base = typeof expectedRevision === 'number' && Number.isFinite(expectedRevision) ? expectedRevision : 0;
  const result = await applyStructureRows(plan, base, force);

  const conflicts: string[] = [];
  STRUCTURE_TABLES.forEach((table) => {
    const applied = new Set(result.applied[table]);
    plan.rows[table].forEach((row) => {
      if (!applied.has(String(row.id))) conflicts.push(plan.labels.get(String(row.id)) || table);
    });
    const deleted = new Set(result.deleted[table]);
    plan.deletes[table].forEach((id) => {
      if (!deleted.has(id)) conflicts.push(plan.labels.get(id) || table);
    });
  });

  await propagateSubjectRenames(plan.renames);

  const unique = Array.from(new Set(conflicts));
  const reported = unique.slice(0, MAX_CONFLICTS_REPORTED);
  if (unique.length > reported.length) reported.push(`and ${unique.length - reported.length} more`);

  return { revision: result.revision, conflicts: reported };
}

// ---------------------------------------------------------------------------
// The blob's remaining job: teachers, the subject catalog and the academic
// years. None of it is structural, all of it is small, and none of it shares a
// revision with the structure any more - renaming a teacher can no longer refuse
// a class edit.
//
// `classes` is never selected and never written here. That is the difference
// between a teacher rename costing a few KB and it costing a megabyte.
// ---------------------------------------------------------------------------
const STATE_COLUMNS = 'id, revision, teachers, catalog, academic_years, current_academic_year_id, current_term_id';

type State = {
  id: string;
  revision: number;
  teachers: any[];
  catalog: Record<string, SubjectCategory>;
  academic_years: any[];
  current_academic_year_id: string;
  current_term_id: string;
};

async function readState(): Promise<State> {
  const { data, error } = await getSupabaseAdmin()
    .from('school_state')
    .select(STATE_COLUMNS)
    .eq('id', 'default')
    .maybeSingle();

  if (error) throw new Error(`Supabase school_state read failed: ${error.message}`);
  return {
    id: 'default',
    revision: typeof data?.revision === 'number' ? data.revision : 0,
    teachers: Array.isArray(data?.teachers) ? data.teachers : [],
    catalog: data?.catalog && typeof data.catalog === 'object' && !Array.isArray(data.catalog) ? data.catalog : {},
    academic_years: Array.isArray(data?.academic_years) ? data.academic_years : [],
    current_academic_year_id: typeof data?.current_academic_year_id === 'string' ? data.current_academic_year_id : '',
    current_term_id: typeof data?.current_term_id === 'string' ? data.current_term_id : '',
  };
}

// Read a single column of the state row, for callers that need only that slice.
async function readColumn<T>(column: string, fallback: T): Promise<T> {
  const { data, error } = await getSupabaseAdmin()
    .from('school_state')
    .select(column)
    .eq('id', 'default')
    .maybeSingle();

  if (error) throw new Error(`Supabase school_state read failed: ${error.message}`);
  const value = (data as Record<string, unknown> | null)?.[column];
  return (value === null || value === undefined) ? fallback : value as T;
}

// `expectedRevision` is the revision the caller built its payload from. It is
// deliberately separate from state.revision: readState() immediately above the
// write always returns the current revision, so guarding on it would compare a
// value against itself and could never reject anything.
async function writeState(state: State, expectedRevision?: number): Promise<State> {
  const nextRevision = state.revision + 1;
  const payload = {
    id: 'default',
    revision: nextRevision,
    updated_at: new Date().toISOString(),
    teachers: state.teachers,
    catalog: state.catalog,
    academic_years: state.academic_years,
    current_academic_year_id: state.current_academic_year_id,
    current_term_id: state.current_term_id,
  };
  // A caller that has not heard from the server yet sends 0 - a tab whose data
  // came from the localStorage cache. Zero is not a revision the row can ever
  // hold, so honouring it would match no row and send the write down the insert
  // path, where it collides with the existing `default` row. Fall back to the
  // revision we just read for that case only.
  const guard = typeof expectedRevision === 'number' && expectedRevision > 0
    ? expectedRevision
    : state.revision;
  // Request only the columns the guard needs: selecting '*' would make PostgREST
  // send the row back, and the row may still carry the classes column.
  const { error } = await getSupabaseAdmin()
    .from('school_state')
    .update(payload)
    .eq('id', 'default')
    .eq('revision', guard)
    .select('id, revision')
    .single();

  if (error) {
    if (error.code === 'PGRST116' && guard === 0) {
      const { error: insertError } = await getSupabaseAdmin()
        .from('school_state')
        .insert(payload)
        .select('id, revision')
        .single();
      if (!insertError) return { ...state, revision: nextRevision };
    }
    const message = error.code === 'PGRST116'
      ? 'The data changed in another session. Reload the page before saving again.'
      : error.message;
    throw new Error(`Supabase school_state write failed: ${message}`);
  }
  return { ...state, revision: nextRevision };
}

export async function seedDefaults(): Promise<void> {
  const [snapshot, teachers, catalog] = await Promise.all([readStructureSnapshot(), getTeachers(), getCatalog()]);
  if (snapshot.classes.length || teachers.length || Object.keys(catalog).length) return;
  await replaceTeachers([
    { id: 't1', name: 'John Doe', initials: 'JD' },
    { id: 't2', name: 'Jane Smith', initials: 'JS' },
  ]);
  await replaceCatalog({
    Mathematics: 'compulsory',
    English: 'compulsory',
    'Integrated Science': 'compulsory',
    Physics: 'optional',
    Chemistry: 'optional',
    Biology: 'optional',
    History: 'optional',
    Geography: 'optional',
  });
  await upsertClasses([{ name: 'Senior 1', level: 'O', streams: [], assessments: [] }], false, 0);
}

export async function getTeachers(): Promise<any[]> {
  return readColumn<any[]>('teachers', []);
}

// Each of the writers below returns the revision it left behind. Telling the
// caller is what keeps the guard meaning "someone else changed this" rather than
// "you changed something else a moment ago".
export async function replaceTeachers(teachers: any[]): Promise<number> {
  const state = await readState();
  const saved = await writeState({ ...state, teachers: Array.isArray(teachers) ? teachers : [] });
  return saved.revision;
}

export async function getCatalog(): Promise<Record<string, SubjectCategory>> {
  return readColumn<Record<string, SubjectCategory>>('catalog', {});
}

export async function replaceCatalog(catalog: Record<string, SubjectCategory>): Promise<number> {
  const state = await readState();
  const saved = await writeState({ ...state, catalog: catalog && typeof catalog === 'object' ? catalog : {} });
  return saved.revision;
}

export async function getAcademicYears(): Promise<any[]> {
  return readColumn<any[]>('academic_years', []);
}

export async function saveAcademicYears(years: any[]): Promise<number> {
  const state = await readState();
  const saved = await writeState({ ...state, academic_years: Array.isArray(years) ? years : [] });
  return saved.revision;
}

export async function getCurrentAcademicYearId(): Promise<string> {
  const years = await getAcademicYears();
  return years.find((year) => year.isActive)?.id || years[0]?.id || '';
}

export async function getCurrentTermId(): Promise<string> {
  const years = await getAcademicYears();
  const year = years.find((item: any) => item.isActive) || years[0];
  return year?.terms?.find((term: any) => term.isActive)?.id || year?.terms?.[0]?.id || '';
}

export async function setCurrentAcademicYearId(id: string): Promise<number> {
  const state = await readState();
  const academicYears = state.academic_years.map((year: any) => ({ ...year, isActive: year.id === id }));
  const saved = await writeState({ ...state, academic_years: academicYears, current_academic_year_id: id });
  return saved.revision;
}

export async function setCurrentTermId(id: string): Promise<number> {
  const state = await readState();
  const academicYears = state.academic_years.map((year: any) => ({
    ...year,
    terms: (year.terms || []).map((term: any) => ({ ...term, isActive: term.id === id })),
  }));
  const saved = await writeState({ ...state, academic_years: academicYears, current_term_id: id });
  return saved.revision;
}

// ---------------------------------------------------------------------------
// Marks. Release 2's write path: one row per mark in public.scores, never the
// blob.
//
// This is the only place the browser's ids meet the relational ones: the ids
// arrive as the blob ids (assessment "asm...", student "stu...") and the
// database resolves them through assessments.blob_id / students.blob_id. Doing
// it in SQL rather than here is deliberate - the id formula then lives next to
// the seed that produced the ids, in public.blob_score_id().
// ---------------------------------------------------------------------------
export type ScoreMark = {
  assessmentId: string;
  studentId: string;
  type: 'general' | 'subject' | 'paper';
  score: number | null;
  subjectName?: string;
  paperName?: string;
};

export type ScoreWriteReport = {
  received: number;
  written: number;
  unmappedStudents: string[];
  unmappedAssessments: string[];
};

export async function upsertAssessmentScores(marks: ScoreMark[]): Promise<ScoreWriteReport> {
  if (marks.length === 0) {
    return { received: 0, written: 0, unmappedStudents: [], unmappedAssessments: [] };
  }

  // `type` is how the client thinks about a mark; what the table stores is the
  // (subject, paper) pair, and blanks are the absent halves. blob_score_value()
  // in the database is what decides whether `score` is a number at all, so this
  // passes it through rather than second-guessing it here.
  const payload = marks.map((mark) => ({
    assessment: mark.assessmentId,
    student: mark.studentId,
    subject: mark.type === 'general' ? '' : (mark.subjectName || ''),
    paper: mark.type === 'paper' ? (mark.paperName || '') : '',
    score: mark.score === undefined ? null : mark.score,
  }));

  const { data, error } = await getSupabaseAdmin()
    .rpc('upsert_assessment_scores', { p_marks: payload });
  if (error) throw new Error(`Score write failed: ${error.message}`);

  const report = (data || {}) as Record<string, unknown>;
  return {
    received: Number(report.received ?? marks.length),
    written: Number(report.written ?? 0),
    unmappedStudents: (report.unmapped_students as string[]) || [],
    unmappedAssessments: (report.unmapped_assessments as string[]) || [],
  };
}

// ---------------------------------------------------------------------------
// Targeted writes: one field on one row.
//
// These go through the same apply_structure_rows() the full save uses rather
// than a direct table update, so the row is stamped with a new structure
// revision. That stamp is what stops another tab holding an older copy of this
// student or stream from writing it back over the change.
// ---------------------------------------------------------------------------
async function applyTargetedRow(table: StructureTable, row: Row): Promise<number> {
  const rows = emptyTables<Row[]>(() => []);
  rows[table] = [row];
  const plan: StructurePlan = {
    rows,
    deletes: emptyTables<string[]>(() => []),
    renames: [],
    labels: new Map(),
  };
  // Forced: the caller is patching one field and has read the row it is patching
  // immediately above, so there is nothing here for a revision check to protect.
  const result = await applyStructureRows(plan, 0, true);
  return result.revision;
}

// Reallocating a student's subjects is a targeted write: it moves one student
// and never touches the marks or anything else in the school.
export async function updateStudentSubjects(studentId: string, subjects: string[], optionalSubjects: string[]): Promise<number> {
  const snapshot = await readStructureSnapshot();
  const student = snapshot.students.find((row) => (
    String(row.blob_id ?? '') === studentId || String(row.id) === studentId
  ));
  // No row yet: the student exists only in the tab that just added them, and the
  // next structural save creates it along with this edit.
  if (!student) return snapshot.revision;

  return applyTargetedRow('students', {
    ...student,
    subjects: stringArray(subjects),
    optional_subjects: stringArray(optionalSubjects),
  });
}

// Same for a teacher assignment - a subject teacher or a class teacher.
export async function updateTeacherAssignment(className: string, streamName: string, type: 'subject' | 'class', teacherId: string | null, subjectName?: string, initials?: string): Promise<number> {
  const snapshot = await readStructureSnapshot();

  // Resolved through the stream, not the class name alone: the caller names a
  // class and a stream but no level, and a class name is only unique within a
  // level.
  const candidates = new Set(snapshot.classes.filter((row) => row.name === className).map((row) => String(row.id)));
  const stream = snapshot.streams.find((row) => row.name === streamName && candidates.has(String(row.class_id)));
  if (!stream) throw new Error('Class stream not found');

  if (type === 'class') {
    return applyTargetedRow('streams', { ...stream, teacher_ref: textOrNull(teacherId) });
  }

  // Scoped through the stream for the same reason: a subject is one row per
  // (level, name), so the name alone does not identify it.
  const subjectIds = new Set(snapshot.subjects.filter((row) => row.name === subjectName).map((row) => String(row.id)));
  const link = snapshot.stream_subjects.find((row) => (
    String(row.stream_id) === String(stream.id) && subjectIds.has(String(row.subject_id))
  ));
  if (!link) throw new Error('Subject not found in this stream');

  return applyTargetedRow('stream_subjects', {
    ...link,
    teacher_ref: textOrNull(teacherId),
    initials: initials === undefined ? link.initials : textOrNull(initials),
  });
}

// ---------------------------------------------------------------------------
// Backup and restore.
// ---------------------------------------------------------------------------

// The export is the whole school in one file: the structure and its marks (which
// only exist as rows now) plus the blob's small columns.
export async function exportBackup(): Promise<any> {
  const [classes, teachers, catalog, academicYears] = await Promise.all([
    serializeClasses(),
    getTeachers(),
    getCatalog(),
    getAcademicYears(),
  ]);
  return {
    version: 2,
    exportedAt: new Date().toISOString(),
    backend: 'supabase-relational',
    data: { teachers, classes, catalog, academicYears },
  };
}

const MARKS_PER_WRITE = 2000;

// The backup carries marks inside the classes array, the way the blob used to.
// They live in public.scores now, so a restore has to write them there too -
// forcibly writing the structure and stopping would bring back every class,
// student and assessment with empty marksheets.
//
// Through the same RPC mark entry uses, in batches: one request carrying ~31k
// marks is a body large enough to be worth avoiding, and each batch is one
// insert statement.
async function restoreMarks(classes: any[]): Promise<void> {
  const marks: ScoreMark[] = [];

  classes.forEach((classItem: any) => {
    (Array.isArray(classItem?.assessments) ? classItem.assessments : []).forEach((assessment: any) => {
      const assessmentId = assessment?.id === undefined || assessment?.id === null ? '' : String(assessment.id);
      if (!assessmentId) return;

      const add = (studentId: string, score: number | null, subjectName?: string, paperName?: string) => {
        if (!studentId) return;
        marks.push({
          assessmentId,
          studentId,
          type: paperName ? 'paper' : (subjectName ? 'subject' : 'general'),
          score,
          subjectName,
          paperName,
        });
      };

      Object.entries(assessment.scores || {}).forEach(([studentId, score]) => {
        add(studentId, score as number | null);
      });
      Object.entries(assessment.subjectScores || {}).forEach(([subjectName, scores]) => {
        Object.entries(scores as Record<string, number | null>).forEach(([studentId, score]) => {
          add(studentId, score, subjectName);
        });
      });
      Object.entries(assessment.paperScores || {}).forEach(([subjectName, papers]) => {
        Object.entries(papers as Record<string, Record<string, number | null>>).forEach(([paperName, scores]) => {
          Object.entries(scores).forEach(([studentId, score]) => {
            add(studentId, score, subjectName, paperName);
          });
        });
      });
    });
  });

  for (let index = 0; index < marks.length; index += MARKS_PER_WRITE) {
    await upsertAssessmentScores(marks.slice(index, index + MARKS_PER_WRITE));
  }
  // Marks the backup does not mention are left alone rather than deleted: a
  // restore is a recovery path, and the safe direction is to add what is there.
}

export async function restoreBackup(payload: any): Promise<void> {
  const data = payload?.data || payload;
  const classes = Array.isArray(data?.classes) ? data.classes : [];
  await replaceTeachers(Array.isArray(data?.teachers) ? data.teachers : []);
  await saveAcademicYears(Array.isArray(data?.academicYears) ? data.academicYears : []);
  await replaceCatalog(data?.catalog && typeof data.catalog === 'object' ? data.catalog : {});
  // Forced: a restore means "make the school look like this", including removing
  // what the backup does not have.
  await upsertClasses(classes, true);
  await restoreMarks(classes);
}

async function countScores(): Promise<number> {
  // A count-only request: PostgREST runs `count(*)` and returns no rows, so the
  // db-max-rows cap that makes a plain select of public.scores useless does not
  // apply.
  const { count, error } = await getSupabaseAdmin()
    .from('scores')
    .select('id', { count: 'exact', head: true });
  if (error) {
    console.error('Score count failed:', error);
    return 0;
  }
  return count ?? 0;
}

export async function getStorageDiagnostics() {
  const [snapshot, teachers, catalog, academicYears, scores] = await Promise.all([
    readStructureSnapshot(),
    getTeachers(),
    getCatalog(),
    getAcademicYears(),
    countScores(),
  ]);

  const terms = academicYears.flatMap((year: any) => year.terms || []);

  return {
    sourceOfTruth: 'public.classes / streams / subjects / stream_subjects / students / assessments (structure), public.scores (marks), public.school_state (teachers, catalog, academic years)',
    counts: {
      teachers: teachers.length,
      classes: snapshot.classes.length,
      streams: snapshot.streams.length,
      students: snapshot.students.length,
      assessments: snapshot.assessments.length,
      subjects: snapshot.stream_subjects.length,
      catalogEntries: Object.keys(catalog).length,
      academicYears: academicYears.length,
      terms: terms.length,
      scores,
    },
  };
}
