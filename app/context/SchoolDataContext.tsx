"use client";

import React, { createContext, useContext, useEffect, useMemo, useState, useCallback, useRef } from 'react';
import useSWR, { mutate } from 'swr';
import { useAuth } from './SupabaseAuthContext';
import { COMPULSORY_OLEVEL_SUBJECTS, OTHER_OLEVEL_SUBJECTS } from './olevelSubjects';
import { ALEVEL_SUBJECTS_CONFIG } from './alevelConfig';

function resolveApiUrl() {
  const configuredUrl = (process.env.NEXT_PUBLIC_API_URL || '/api').replace(/\/+$/, '');
  if (!configuredUrl) return '/api';
  if (configuredUrl === '/api' || configuredUrl.endsWith('/api')) return configuredUrl;
  return `${configuredUrl}/api`;
}

// Exported so anything that talks to the API resolves the base the same way,
// rather than hard-coding `/api` in a second place and being wrong wherever the
// app is served from a configured URL.
export const API_URL = resolveApiUrl();

async function fetcher<T>(url: string): Promise<T> {
  const response = await fetch(url);
  const payload = await response.json().catch(() => null);

  if (!response.ok) {
    const message = payload && typeof payload === 'object' && 'error' in payload
      ? String((payload as { error?: unknown }).error)
      : `HTTP ${response.status}`;
    throw new Error(message);
  }

  if (payload && typeof payload === 'object' && !Array.isArray(payload) && 'error' in payload) {
    throw new Error(String((payload as { error?: unknown }).error));
  }

  return payload as T;
}

function readLocalSnapshot<T>(key: string): T | undefined {
  if (typeof window === 'undefined') return undefined;
  try {
    const value = localStorage.getItem(key);
    return value ? JSON.parse(value) as T : undefined;
  } catch {
    return undefined;
  }
}

// The classes crash-recovery buffer, together with the revision of the school
// the buffered copy was built from. Both are written at the same moment, so they
// cannot disagree, and the revision is what lets a buffer restored on the next
// visit be recognised as older than the server's copy instead of being pushed
// back over whatever was saved in between.
const CLASSES_BUFFER_KEY = 'school:classes_buffer';
const CLASSES_BUFFER_REVISION_KEY = 'school:classes_buffer_revision';

function writeClassesBuffer(classes: unknown, revision: number) {
  localStorage.setItem(CLASSES_BUFFER_KEY, JSON.stringify(classes));
  localStorage.setItem(CLASSES_BUFFER_REVISION_KEY, String(revision));
}

// Adopt the revision a write reported leaving behind.
//
// Every write to school_state moves the revision on, and the browser has to
// adopt the new number: the revision it names on its next save is what the
// server checks, so a client that is not told is holding a copy that looks
// stale, and its next save is refused as if another session had changed the
// data - even though the write that moved the revision was its own.
//
// The higher of the two wins rather than the latest reply, because two writes
// from this tab can answer out of order, and the reply to the older one names
// the older revision.
function adoptRevisionFromPayload(payload: unknown, target: { current: number }): void {
  const revision = payload && typeof payload === 'object' && !Array.isArray(payload)
    ? (payload as { revision?: unknown }).revision
    : undefined;
  if (typeof revision === 'number' && revision > target.current) target.current = revision;
}

async function adoptRevision(response: Response, target: { current: number }): Promise<void> {
  adoptRevisionFromPayload(await response.json().catch(() => null), target);
}

export type SubjectCategory = 'compulsory' | 'optional';

export type Assessment = {
  id: string;
  name: string;
  date?: string;
  maxScore?: number;
  academicYearId: string;
  termId: string;
  scores: Record<string, number | null>;
  subjectScores?: Record<string, Record<string, number | null>>;
  paperScores?: Record<string, Record<string, Record<string, number | null>>>;
};

export type AssessmentReport = {
  assessmentId: string;
  name: string;
  date?: string;
  maxScore?: number | undefined;
  average?: number | null;
  min?: number | null;
  max?: number | null;
  count: number;
  missing: number;
};

export type SubjectAuditReport = {
  className: string;
  classLevel: 'O' | 'A';
  streamName: string;
  subjectName: string;
  teacherId?: string;
  teacherName?: string;
  totalStudents: number;
  assessmentId: string;
  assessmentName: string;
  assessmentDate?: string;
};

export type AssessmentCSVRow = {
  className?: string;
  assessmentId?: string;
  assessmentName?: string;
  date?: string;
  maxScore?: string;
  studentID?: string;
  studentName?: string;
  studentInternalId?: string;
  score?: string;
};

export type Student = {
  id: string;
  studentID: string;
  firstName: string;
  secondName: string;
  otherNames?: string;
  gender: 'Male' | 'Female';
  optionalSubjects: string[];
  subjects: string[];
};

export type Teacher = {
  id: string;
  name: string;
  email?: string;
  initials?: string;
  password?: string;
};

export type SubjectEntry = {
  name: string;
  initials?: string;
  teacherId?: string;
  category?: 'compulsory' | 'optional';
  papers?: string[];
};

export type Stream = {
  name: string;
  subjects: SubjectEntry[];
  students: Student[];
  classTeacherId?: string;
};

export type ClassItem = {
  name: string;
  level: 'O' | 'A';
  streams: Stream[];
  assessments?: Assessment[];
  // Set by a read that did not fetch this class's students (?students=none).
  // Absent means the student lists are the whole list, which is what every
  // other read and every copy the client builds itself means. It rides in the
  // data rather than beside it on purpose: the buffer, the cache and the save
  // body are all copies of this array, and a flag kept anywhere else would be
  // the one thing they could disagree about. A save that disagrees deletes
  // students it never read.
  studentsLoaded?: boolean;
};

export interface Term {
  id: string;
  name: string;
  number: 1 | 2 | 3;
  startDate: string;
  endDate: string;
  isActive: boolean;
}

export interface AcademicYear {
  id: string;
  name: string;
  startDate: string;
  endDate: string;
  isActive: boolean;
  terms: Term[];
}

const defaultClasses: ClassItem[] = [
  {
    name: 'Senior 1',
    level: 'O',
    streams: [
      { name: 'A', subjects: [{ name: 'Mathematics' }, { name: 'English' }, { name: 'Geography' }], students: [] },
      { name: 'B', subjects: [{ name: 'Mathematics' }, { name: 'English' }], students: [] },
    ],
    assessments: [],
  },
  {
    name: 'Senior 2',
    level: 'O',
    streams: [
      { name: 'A', subjects: [{ name: 'Mathematics' }, { name: 'Biology' }], students: [] },
      { name: 'B', subjects: [{ name: 'Mathematics' }, { name: 'Biology' }], students: [] },
    ],
    assessments: [],
  },
  {
    name: 'Senior 3',
    level: 'O',
    streams: [{ name: 'A', subjects: [{ name: 'Physics' }, { name: 'Chemistry' }], students: [] }],
    assessments: [],
  },
  {
    name: 'Senior 4',
    level: 'O',
    streams: [{ name: 'A', subjects: [{ name: 'Economics' }, { name: 'History' }], students: [] }],
    assessments: [],
  },
  {
    name: 'Senior 5',
    level: 'A',
    streams: [{ name: 'Science', subjects: [{ name: 'Mathematics' }, { name: 'Physics' }], students: [] }],
    assessments: [],
  },
  {
    name: 'Senior 6',
    level: 'A',
    streams: [{ name: 'Arts', subjects: [{ name: 'Literature' }, { name: 'History' }], students: [] }],
    assessments: [],
  },
];

const defaultCatalog: Record<string, SubjectCategory> = {
  ...Object.fromEntries(COMPULSORY_OLEVEL_SUBJECTS.map((s) => [s, 'compulsory' as const])),
  ...Object.fromEntries(OTHER_OLEVEL_SUBJECTS.map((s) => [s, 'optional' as const])),
};

// Default academic years
function getDefaultAcademicYears(): AcademicYear[] {
  const currentYear = new Date().getFullYear().toString();
  return [
    {
      id: 'year-' + Date.now(),
      name: currentYear,
      startDate: `${currentYear}-01-01`,
      endDate: `${currentYear}-12-31`,
      isActive: true,
      terms: [
        {
          id: 'term-1-' + Date.now(),
          name: 'Term 1',
          number: 1,
          startDate: `${currentYear}-01-01`,
          endDate: `${currentYear}-03-31`,
          isActive: false,
        },
        {
          id: 'term-2-' + Date.now(),
          name: 'Term 2',
          number: 2,
          startDate: `${currentYear}-05-01`,
          endDate: `${currentYear}-08-31`,
          isActive: false,
        },
        {
          id: 'term-3-' + Date.now(),
          name: 'Term 3',
          number: 3,
          startDate: `${currentYear}-09-01`,
          endDate: `${currentYear}-11-30`,
          isActive: true,
        },
      ]
    }
  ];
}

function normalizeClasses(input: any): ClassItem[] {
  if (!Array.isArray(input)) return defaultClasses;
  try {
    return input.map((c: any) => {
      if (!c || typeof c !== 'object') return { name: 'Unnamed', level: 'O', streams: [], assessments: [] };
      const streams = Array.isArray(c.streams)
        ? c.streams.map((s: any) => {
          if (!s || typeof s !== 'object') return { name: 'A', subjects: [], students: [] };
          return {
            name: String(s.name ?? 'A'),
            subjects: (Array.isArray(s.subjects) ? s.subjects : []).map((sub: any) =>
              typeof sub === 'string' ? { name: sub } : {
                name: String(sub?.name ?? ''),
                initials: sub?.initials,
                teacherId: sub?.teacherId,
                // Do not invent "optional" — missing category is resolved via catalog.
                category: sub?.category === 'compulsory' || sub?.category === 'optional'
                  ? sub.category
                  : undefined,
                papers: Array.isArray(sub?.papers) ? sub.papers : undefined
              }
            ),
            students: (Array.isArray(s.students) ? s.students : []).map((stu: any) => ({
              id: stu?.id ?? Math.random().toString(36).slice(2, 9),
              studentID: stu?.studentID ?? '',
              firstName: stu?.firstName ?? '',
              secondName: stu?.secondName ?? '',
              otherNames: stu?.otherNames ?? '',
              gender: stu?.gender === 'Female' ? 'Female' : 'Male',
              optionalSubjects: Array.isArray(stu?.optionalSubjects) ? stu.optionalSubjects.slice(0, 2) : [],
              subjects: Array.isArray(stu?.subjects) ? stu.subjects : [],
            })),
            classTeacherId: s?.classTeacherId ? String(s.classTeacherId) : undefined,
          };
        })
        : [];
      const assessments = Array.isArray(c.assessments)
        ? c.assessments.map((a: any) => ({
          id: a?.id ?? Math.random().toString(36).slice(2, 9),
          name: String(a?.name ?? 'Assessment'),
          date: a?.date ? String(a.date) : undefined,
          maxScore: typeof a?.maxScore === 'number' ? a.maxScore : undefined,
          academicYearId: a?.academicYearId || '',
          termId: a?.termId || '',
          scores: a?.scores && typeof a.scores === 'object' ? a.scores : {},
          subjectScores: a?.subjectScores && typeof a.subjectScores === 'object' ? a.subjectScores : undefined,
          paperScores: a?.paperScores && typeof a.paperScores === 'object' ? a.paperScores : undefined,
        }))
        : [];
      return {
        name: String(c.name ?? 'Unnamed'),
        level: c.level === 'A' ? 'A' : 'O',
        streams,
        assessments,
        // Carried, not dropped: this function rebuilds every class, and the mark
        // is the only thing standing between a save built on a read that had no
        // students and the deletion of the students it never saw.
        studentsLoaded: c.studentsLoaded === false || c.studentsLoaded === true ? c.studentsLoaded : undefined,
      };
    });
  } catch (e) {
    return defaultClasses;
  }
}

// What a scoped read and the students fetched back for it are matched on. A
// class name is only unique within a level, so the level is part of the key.
function scopedClassKey(level: string, name: string): string {
  return `${level}|${name}`;
}

// Put a class's students into a copy of the school that was read without them.
//
// A scoped read answers with every class empty and marked `studentsLoaded:
// false`. When the page that asked for it has fetched its own class, this fills
// that class in and drops the mark, which is the moment the class stops being "a
// class whose students were never read" and becomes an ordinary class a save may
// delete from. Every other class keeps both its mark and its empty list, so the
// save guard still cannot delete a student it was never shown.
function applyLoadedStudents(classes: ClassItem[], loaded: Map<string, Record<string, Student[]>>): ClassItem[] {
  if (loaded.size === 0) return classes;
  return classes.map((cls) => {
    const byStream = loaded.get(scopedClassKey(cls.level, cls.name));
    if (!byStream) return cls;
    const next: ClassItem = {
      ...cls,
      streams: cls.streams.map((stream) => ({ ...stream, students: byStream[stream.name] ?? [] })),
    };
    delete next.studentsLoaded;
    return next;
  });
}

// How a page tells the provider to read the school without its students, and
// which class it wants read back. Its own context rather than a member of the
// data context: this is a question a page asks, not part of the school.
const SchoolScopeContext = createContext<(request: { level: string; name: string } | null) => void>(() => {});

type SchoolDataContextType = {
  classes: ClassItem[];
  setClasses: React.Dispatch<React.SetStateAction<ClassItem[]>>;
  teachers: Teacher[];
  catalog: Record<string, SubjectCategory>;
  isHydrated: boolean;
  addTeacher: (teacher: { name: string; email?: string; initials?: string; password?: string }) => Promise<string>;
  editTeacher: (id: string, updates: { name?: string; email?: string; initials?: string; password?: string }) => Promise<void>;
  removeTeacher: (id: string) => void;
  setCategory: (subject: string, category: SubjectCategory, level?: 'O' | 'A') => void;
  addSubjectToStream: (classIndex: number, streamName: string, subject: string, teacherId?: string, initials?: string, category?: SubjectCategory, papers?: string[]) => void;
  addSubjectToAllStreams: (subject: string, teacherId?: string, initials?: string, category?: SubjectCategory) => void;
  removeSubjectFromStream: (classIndex: number, streamName: string, subjectIndex: number) => void;
  updateSubjectInStream: (classIndex: number, streamName: string, subjectIndex: number, updates: Partial<SubjectEntry>) => Promise<void>;
  addStudentToStream: (classIndex: number, streamName: string, student: Omit<Student, 'id' | 'subjects'> & { subjects?: string[] }) => void;
  editStudentInStream: (classIndex: number, streamName: string, studentIndex: number, updates: Partial<Student>) => Promise<void>;
  removeStudentFromStream: (classIndex: number, streamName: string, studentIndex: number) => void;
  importStudentsToStream: (classIndex: number, streamName: string, students: Array<Partial<Student>>) => void;
  setClassTeacher: (classIndex: number, streamName: string, teacherId: string | null) => Promise<void>;
  addAssessmentToClass: (classIndex: number, assessment: Omit<Assessment, 'id' | 'scores' | 'subjectScores'> & Partial<Pick<Assessment, 'scores' | 'subjectScores'>>) => string;
  removeAssessmentFromClass: (classIndex: number, assessmentId: string) => void;
  setScoreForAssessment: (classIndex: number, assessmentId: string, studentId: string, score: number | null) => void;
  setSubjectScoreForAssessment: (classIndex: number, assessmentId: string, subjectName: string, studentId: string, score: number | null) => void;
  setPaperScoreForAssessment: (classIndex: number, assessmentId: string, subjectName: string, paperName: string, studentId: string, score: number | null) => void;
  updateAssessmentInClass: (classIndex: number, assessmentId: string, updates: Partial<Assessment>) => void;
  getAssessmentReportsForClass: (classIndex: number) => AssessmentReport[];
  getSubjectsWithMissingScoresForAudit: (classIndex: number, assessmentId: string) => SubjectAuditReport[];
  exportAssessmentsCSV: (classIndex: number) => string;
  importAssessmentsFromCSV: (classIndex: number, csvText: string) => { created: number; updated: number };
  isSaving: boolean;
  syncError: string | null;
  // Set when a classes save committed only part of what it was given, because
  // another session had changed one of the entities it tried to write. Names what
  // could not be written, so the user can reload and retry those edits.
  saveWarning: string | null;
  hasUnsavedChanges: boolean;
  saveChanges: () => Promise<void>;
  academicYears: AcademicYear[];
  currentAcademicYearId: string;
  currentTermId: string;
  setAcademicYears: (years: AcademicYear[] | ((prev: AcademicYear[]) => AcademicYear[])) => void;
  setCurrentAcademicYearId: (id: string) => void;
  setCurrentTermId: (id: string) => void;
};

const SchoolDataContext = createContext<SchoolDataContextType | undefined>(undefined);

function makeId(prefix: string) {
  return `${prefix}${Math.random().toString(36).slice(2, 9)}`;
}

// Identity of one mark, matching the tuple the database keys a scores row by:
// (assessment, student, subject, paper). `type` is in the key because a general
// mark and a subject mark for the same assessment and student are two different
// rows. Two edits to the same mark collapse to one queued entry, so the batch a
// teacher's typing produces is one entry per mark they touched, not one per
// keystroke.
export type QueuedMark = {
  assessmentId: string;
  studentId: string;
  type: 'general' | 'subject' | 'paper';
  score: number | null;
  subjectName?: string;
  paperName?: string;
};

function markKey(mark: QueuedMark) {
  return `${mark.assessmentId}|${mark.studentId}|${mark.type}|${mark.subjectName ?? ''}|${mark.paperName ?? ''}`;
}

export function toSubjectName(subject: SubjectEntry | string) {
  return typeof subject === 'string' ? subject : subject.name;
}

function escapeCsvValue(value: unknown) {
  const text = String(value ?? '');
  return /[",\n]/.test(text) ? `"${text.replace(/"/g, '""')}"` : text;
}

function parseCsvLine(line: string) {
  const result: string[] = [];
  let current = '';
  let inQuotes = false;

  for (let i = 0; i < line.length; i += 1) {
    const char = line[i];
    if (char === '"') {
      if (inQuotes && line[i + 1] === '"') {
        current += '"';
        i += 1;
      } else {
        inQuotes = !inQuotes;
      }
      continue;
    }
    if (char === ',' && !inQuotes) {
      result.push(current);
      current = '';
      continue;
    }
    current += char;
  }

  result.push(current);
  return result;
}

const EMPTY_TEACHERS: Teacher[] = [];

// What /api/classes answers with. The revision is the version of the school the
// classes were read from, and every save sends it back so the server can tell
// whether the copy being written is still the current one.
type ClassesPayload = { revision: number; classes: ClassItem[] };

// What /api/revision answers with: the two counters, and nothing else.
//
// They move independently - a structural save moves `structure`, a teacher,
// catalog or academic-year save moves `blob` - so both have to be watched, and
// they are watched separately because only `structure` can change the classes
// array. `structure` is null until migration 008 has run.
type RevisionsPayload = { structure: number | null; blob: number | null };

export function SchoolDataProvider({ children }: { children: React.ReactNode }) {
  const { isAuthenticated } = useAuth();

  // Which class a page on screen wants its students back for, and whether a page
  // has had the chance to ask yet.
  //
  // The read is held back for one tick so the answer is known before it is made.
  // A page declares its scope from its own mount effect and React runs a child's
  // effects before its parent's, so by the time the effect below runs the answer
  // is in. Without the hold, the one page that exists to avoid the 1.44 MB read
  // would issue it first and the scoped read would only be the second one.
  const [scopedClass, setScopedClass] = useState<{ level: string; name: string } | null>(null);
  const [scopeSettled, setScopeSettled] = useState(false);
  useEffect(() => { setScopeSettled(true); }, []);

  const declareScope = useCallback((request: { level: string; name: string } | null) => {
    // A repeat of the same answer is dropped rather than stored. A page
    // re-declares whenever its own state settles, and a fresh object for the
    // same class would look like a change and cost another read of that class's
    // students.
    setScopedClass((previous) => {
      if (!previous && !request) return previous;
      if (previous && request && previous.level === request.level && previous.name === request.name) return previous;
      return request;
    });
  }, []);

  // The students a scoped read has fetched back, keyed by scopedClassKey(). A ref
  // and not state because it is never drawn: it is applied to whatever copy of
  // the school is current at the moment it is used, which is what stops it from
  // being the stale copy on a later read.
  const loadedStudents = useRef<Map<string, Record<string, Student[]>>>(new Map());
  // Counts the student reads issued, so an answer to a class the page has since
  // left cannot land after the answer for the class it is on now.
  const studentsRead = useRef(0);

  // The whole school, or the whole school with nobody in it. See
  // useScopedStudents() for what asks for the second and why it is safe.
  const classesKey = !scopeSettled
    ? null
    : scopedClass
      ? `${API_URL}/classes?students=none`
      : `${API_URL}/classes`;

  // Polling is tied to the session: a signed-out tab (including one closed by the
  // idle timeout) stops calling the API instead of pulling the school blob
  // forever.
  //
  // Only the probe polls. The school itself is fetched on load and then only
  // when the probe says something moved, because one read of it is ~1.4 MB:
  // polling it every five minutes cost ~17 MB an hour per open tab, which is
  // ~114 GB a month for 40 teachers against a 5 GB allowance. The probe is
  // ~120 bytes and two primary-key lookups, so a minute is affordable.
  const { data: revisions } = useSWR<RevisionsPayload>(
    `${API_URL}/revision`,
    fetcher,
    {
      fallbackData: undefined,
      refreshInterval: isAuthenticated ? 60000 : 0,
      revalidateOnFocus: false,
      dedupingInterval: 30000,
      // A probe is worth ~nothing to the user: if it fails, the next real read
      // will report the same problem far more clearly. Retrying it in a tight
      // loop would only add traffic to a database that is evidently unwell.
      shouldRetryOnError: false
    }
  );
  const { data: classesData, error: classesError, isLoading: classesLoading } = useSWR<ClassesPayload>(
    classesKey,
    fetcher,
    {
      fallbackData: undefined,
      // No timer. `revisions` above is what decides when this is re-read.
      refreshInterval: 0,
      revalidateOnFocus: false,
      dedupingInterval: 10000
    }
  );
  const { data: teachersData, error: teachersError, isLoading: teachersLoading } = useSWR<Teacher[]>(
    `${API_URL}/teachers`,
    fetcher, {
    fallbackData: EMPTY_TEACHERS,
    // No timer either: a teacher change moves the probe's `blob` counter.
    refreshInterval: 0,
    revalidateOnFocus: false
  }
  );
  const { data: catalogData, error: catalogError, isLoading: catalogLoading } = useSWR<Record<string, SubjectCategory>>(
    `${API_URL}/catalog`,
    fetcher, {
    fallbackData: defaultCatalog,
    refreshInterval: 0,
    revalidateOnFocus: false
  }
  );

  const [classes, setClassesState] = useState<ClassItem[]>(defaultClasses);
  const [teachers, setTeachersState] = useState<Teacher[]>([]);
  const [catalog, setCatalogState] = useState<Record<string, SubjectCategory>>(defaultCatalog);

  // Academic years state
  const [academicYears, setAcademicYearsState] = useState<AcademicYear[]>(getDefaultAcademicYears());
  const [currentAcademicYearId, setCurrentAcademicYearIdState] = useState<string>('');
  const [currentTermId, setCurrentTermIdState] = useState<string>('');

  const [isSaving, setIsSaving] = useState(false);
  const [syncError, setSyncError] = useState<string | null>(null);
  // Set when a classes save committed only part of what it was given. Deliberately
  // separate from syncError: what did save is committed, so this must not read as
  // a failure or stop the polling that syncError stops.
  const [saveWarning, setSaveWarning] = useState<string | null>(null);

  // `scores` is separate from `classes` on purpose. A mark no longer changes
  // `classes`, because the classes save rewrites the whole ~900 KB
  // school_state blob - doing that for a mark is the bug this migration exists
  // to remove. A mark sets `scores` instead, which flushes to
  // /api/assessments/scores and writes one row per mark.
  const [dirty, setDirty] = useState({
    classes: false,
    scores: false,
    teachers: false,
    catalog: false
  });

  const hasUnsavedChanges = dirty.classes || dirty.scores || dirty.teachers || dirty.catalog;

  // Read the page's own class's students, for a page that was read the school
  // without them.
  //
  // It waits for the school itself, because the class has to exist in the read
  // before its students mean anything, and it re-reads whenever the school is
  // re-read (`classesData` changes identity), so a class whose students moved in
  // another tab is picked up along with everything else. It is skipped while
  // this tab has edits of its own in flight: replacing a class with the server's
  // copy in the middle of an edit is how an edit gets lost, and the effect runs
  // again the moment the tab is clean.
  useEffect(() => {
    if (!scopedClass || !classesData || isSaving || syncError || dirty.classes) return;

    const key = scopedClassKey(scopedClass.level, scopedClass.name);
    const generation = ++studentsRead.current;
    let cancelled = false;

    fetch(`${API_URL}/students?level=${encodeURIComponent(scopedClass.level)}&class=${encodeURIComponent(scopedClass.name)}`)
      .then((response) => (response.ok ? response.json() : null))
      .then((payload) => {
        if (cancelled || generation !== studentsRead.current) return;
        if (!payload || typeof payload !== 'object' || Array.isArray(payload)) return;
        // An empty answer is the one answer that is not believed. It means the
        // class was not found rather than that it has nobody in it - a class with
        // empty streams still names them - and accepting it would clear the mark
        // on a class while wiping the students it does have, which is exactly the
        // deletion the mark exists to prevent. Nothing is drawn differently
        // either way: both leave the class showing empty.
        if (Object.keys(payload).length === 0) return;

        loadedStudents.current.set(key, payload as Record<string, Student[]>);
        setClassesState((previous) => applyLoadedStudents(previous, loadedStudents.current));
      })
      .catch((error) => {
        // Not reported and not fatal. The page still has the class, its streams
        // and its assessments - it is showing one class empty, which is exactly
        // what "these students were not read" looks like on screen and what the
        // save guard makes of it. The next re-read tries again.
        console.warn('Failed to read the scoped class students:', error);
      });

    return () => { cancelled = true; };
  }, [scopedClass, classesData, isSaving, syncError, dirty.classes]);

  const [localSnapshotsLoaded, setLocalSnapshotsLoaded] = useState(false);

  // Load academic years from localStorage
  // In SchoolDataContext.tsx - Find the useEffect that loads academic years

  useEffect(() => {
    const saved = localStorage.getItem('academicYears');
    if (saved) {
      try {
        const parsed = JSON.parse(saved);
        if (Array.isArray(parsed) && parsed.length > 0) {
          // Ensure each year has a terms array
          const validatedYears = parsed.map((year: any) => ({
            ...year,
            terms: Array.isArray(year.terms) ? year.terms : []
          }));

          setAcademicYearsState(validatedYears);

          // Set current year and term
          const activeYear = validatedYears.find((y: AcademicYear) => y.isActive);
          if (activeYear) {
            setCurrentAcademicYearIdState(activeYear.id);
            const activeTerm = activeYear.terms.find((t: Term) => t.isActive);
            if (activeTerm) {
              setCurrentTermIdState(activeTerm.id);
            } else if (activeYear.terms.length > 0) {
              setCurrentTermIdState(activeYear.terms[0].id);
            }
          } else if (validatedYears.length > 0) {
            setCurrentAcademicYearIdState(validatedYears[0].id);
            if (validatedYears[0].terms.length > 0) {
              setCurrentTermIdState(validatedYears[0].terms[0].id);
            }
          }
          return;
        }
      } catch (e) {
        console.error('Failed to parse academic years:', e);
      }
    }
    // If no saved data, use defaults
    const defaults = getDefaultAcademicYears();
    setAcademicYearsState(defaults);
    setCurrentAcademicYearIdState(defaults[0].id);
    const activeTerm = defaults[0].terms.find(t => t.isActive);
    setCurrentTermIdState(activeTerm ? activeTerm.id : defaults[0].terms[0].id);
    localStorage.setItem('academicYears', JSON.stringify(defaults));
  }, []);

  // Save academic years to localStorage when they change
  useEffect(() => {
    if (academicYears.length > 0) {
      localStorage.setItem('academicYears', JSON.stringify(academicYears));
    }
  }, [academicYears]);

  // Save current academic year to localStorage when it changes
  useEffect(() => {
    if (currentAcademicYearId) {
      localStorage.setItem('currentAcademicYearId', currentAcademicYearId);
    }
  }, [currentAcademicYearId]);

  // Save current term to localStorage when it changes
  useEffect(() => {
    if (currentTermId) {
      localStorage.setItem('currentTermId', currentTermId);
    }
  }, [currentTermId]);

  // Server sync for academic years. Academic years are persisted server-side so every
  // client (admin, teachers) shares the same year/term IDs. Assessment year/term
  // references in the DB would otherwise drift across browsers (IDs were Date.now()-based).
  const academicYearsSyncedRef = useRef(false);
  // The academic years the server is known to hold, as JSON.
  //
  // Adopting the server's years into state used to be enough to make the effect
  // below POST them straight back: every page load rewrote the whole ~900 KB
  // school_state row to store a copy of what was already in it, and moved its
  // revision on. That is what made the first save from a freshly loaded tab look
  // like it was built on a stale copy.
  const academicYearsOnServer = useRef('');

  useEffect(() => {
    let cancelled = false;

    (async () => {
      try {
        const res = await fetch(`${API_URL}/academic-years`);
        if (!res.ok || cancelled) return;
        const serverYears = await res.json();
        if (cancelled) return;

        if (Array.isArray(serverYears) && serverYears.length > 0) {
          // Server is authoritative: adopt its years and re-derive the active period.
          setAcademicYearsState(serverYears);
          academicYearsOnServer.current = JSON.stringify(serverYears);
          localStorage.setItem('academicYears', JSON.stringify(serverYears));

          const savedYearId = localStorage.getItem('currentAcademicYearId');
          const savedTermId = localStorage.getItem('currentTermId');
          const savedYear = savedYearId
            ? serverYears.find((y: AcademicYear) => y.id === savedYearId)
            : undefined;

          if (savedYear) {
            setCurrentAcademicYearIdState(savedYearId as string);
            const term = (savedTermId && savedYear.terms.find((t: Term) => t.id === savedTermId))
              || savedYear.terms.find((t: Term) => t.isActive)
              || savedYear.terms[0];
            if (term) setCurrentTermIdState(term.id);
          } else {
            const activeYear = serverYears.find((y: AcademicYear) => y.isActive) || serverYears[0];
            if (activeYear) {
              setCurrentAcademicYearIdState(activeYear.id);
              const term = activeYear.terms.find((t: Term) => t.isActive) || activeYear.terms[0];
              if (term) setCurrentTermIdState(term.id);
            }
          }
        } else {
          // Server empty: push any local data up so other clients share it.
          const localRaw = localStorage.getItem('academicYears');
          if (localRaw) {
            const local = JSON.parse(localRaw);
            if (Array.isArray(local) && local.length > 0) {
              const response = await fetch(`${API_URL}/academic-years`, {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify(local),
              });
              // This is the seed of the years, so the effect below has nothing
              // left to send - but it did move the row's revision on.
              academicYearsOnServer.current = JSON.stringify(local);
              if (response.ok) await adoptRevision(response, classesRevision);
            }
          }
        }
      } catch (e) {
        console.warn('Failed to sync academic years with server:', e);
      } finally {
        academicYearsSyncedRef.current = true;
      }
    })();

    return () => { cancelled = true; };
  }, []);

  // Persist academic years to the server when they change (after initial sync).
  useEffect(() => {
    if (!academicYearsSyncedRef.current) return;
    if (!Array.isArray(academicYears) || academicYears.length === 0) return;

    // Only when they actually differ from what the server holds. Taking the
    // server's copy into state re-runs this effect, and sending that copy back
    // was a full school_state rewrite for no change - on every page load.
    const serialized = JSON.stringify(academicYears);
    if (serialized === academicYearsOnServer.current) return;

    const timer = setTimeout(() => {
      academicYearsOnServer.current = serialized;
      fetch(`${API_URL}/academic-years`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: serialized,
      })
        // Saving the years rewrites school_state, so it moves the revision on.
        // Nothing here waits for the response, which is exactly why it has to be
        // read: the next classes save from this tab would name the revision from
        // before this write and be refused as if another session had saved.
        .then(async (response) => {
          if (!response.ok) return;
          await adoptRevision(response, classesRevision);
        })
        .catch((e) => console.warn('Failed to save academic years:', e));
    }, 800);
    return () => clearTimeout(timer);
  }, [academicYears]);

  useEffect(() => {
    if (hasUnsavedChanges) {
      console.log("Unsaved changes detected:", dirty);
    }
  }, [hasUnsavedChanges, dirty]);

  // Load buffered changes or the last good API snapshot on mount. This is the
  // client-side half of the SQLite/Supabase hybrid: a temporary API outage
  // must not replace usable local data with an error payload or empty defaults.
  useEffect(() => {
    try {
      const bufferedClasses = localStorage.getItem("school:classes_buffer");
      const bufferedTeachers = localStorage.getItem("school:teachers_buffer");
      const bufferedCatalog = localStorage.getItem("school:catalog_buffer");

      const cachedClasses = readLocalSnapshot<ClassItem[]>("school:classes_cache");
      const cachedTeachers = readLocalSnapshot<Teacher[]>("school:teachers_cache");
      const cachedCatalog = readLocalSnapshot<Record<string, SubjectCategory>>("school:catalog_cache");

      if (bufferedClasses) {
        setClassesState(normalizeClasses(JSON.parse(bufferedClasses)));
        setDirty(d => ({ ...d, classes: true }));
      } else if (cachedClasses) {
        setClassesState(normalizeClasses(cachedClasses));
      }
      if (bufferedTeachers) {
        setTeachersState(JSON.parse(bufferedTeachers));
        setDirty(d => ({ ...d, teachers: true }));
      } else if (cachedTeachers) {
        setTeachersState(cachedTeachers);
      }
      if (bufferedCatalog) {
        setCatalogState(JSON.parse(bufferedCatalog));
        setDirty(d => ({ ...d, catalog: true }));
      } else if (cachedCatalog) {
        setCatalogState(cachedCatalog);
      }
      setLocalSnapshotsLoaded(true);
    } catch (e) {
      console.warn("Failed to load buffered data from localStorage", e);
      setLocalSnapshotsLoaded(true);
    }
  }, []);

  // API errors are recoverable in hybrid mode because local snapshots remain
  // available. Loading must finish before consumers run migrations or save.
  //
  // `scopeSettled` is part of this and not decoration: while the classes read is
  // held back for the tick described above there is no request in flight, so the
  // three flags below would all read "finished" and consumers would run - and
  // save - against nothing but a cached copy.
  const isHydrated = localSnapshotsLoaded && scopeSettled && !classesLoading && !teachersLoading && !catalogLoading;

  const lastUpdate = useRef<Record<string, number>>({ classes: 0, teachers: 0, catalog: 0 });
  const lastSynced = useRef<Record<string, any>>({ classes: null, teachers: null, catalog: null });
  // The version of the school the in-memory `classes` were built from. Sent as
  // the save guard, and refreshed from every response, so a tab that is behind
  // is refused instead of quietly deleting the work done since it loaded.
  const classesRevision = useRef<number>(0);
  // The restored buffer is judged once, the first time the server's copy
  // arrives; after that its revision is settled and cannot change underneath us.
  const bufferChecked = useRef(false);
  const pendingSyncs = useRef<Set<string>>(new Set());
  // Marks waiting to be written to public.scores, keyed by markKey(). Declared
  // here rather than next to the flush below because the unload handler reads
  // it too. Nothing in here touches the classes blob.
  const markQueue = useRef<Map<string, QueuedMark>>(new Map());
  // Serialises mark flushes the same way classSaveQueue serialises class saves:
  // one request at a time, in order, so an older batch can never land after a
  // newer one and put a stale value back.
  const markSaveQueue = useRef(Promise.resolve());
  // The counters this tab has already acted on, and whether the structure has
  // moved since it last managed to re-read the school. Both are refs because
  // neither is drawn: the probe's answer is only ever a reason to fetch
  // something else, and rendering on it would re-render the whole tree once a
  // minute to display nothing.
  const seenRevisions = useRef<RevisionsPayload | null>(null);
  const structureBehind = useRef(false);

  // Warn user if leaving while saving or with unsaved changes, plus best-effort beacon save
  useEffect(() => {
    const handleBeforeUnload = (e: BeforeUnloadEvent) => {
      // Flush the crash-recovery buffers synchronously. The sendBeacon calls
      // below cannot carry the classes payload: browsers cap beacon bodies at
      // roughly 64 KB and the classes array is ~900 KB, so those marks were
      // dropped without any error. localStorage is the only channel that
      // reliably survives the unload.
      if (hasUnsavedChanges) {
        try {
          if (dirty.classes || dirty.scores) writeClassesBuffer(classes, classesRevision.current);
          if (dirty.teachers) localStorage.setItem('school:teachers_buffer', JSON.stringify(teachers));
          if (dirty.catalog) localStorage.setItem('school:catalog_buffer', JSON.stringify(catalog));
        } catch { /* storage full or unavailable */ }
      }

      // Best-effort synchronous flush to the server using sendBeacon
      if (hasUnsavedChanges && typeof navigator !== 'undefined' && 'sendBeacon' in navigator) {
        try {
          // Unsent marks are the one payload small enough for a beacon: a batch
          // of marks is a few hundred bytes, while the classes array is ~900 KB
          // and is dropped by the browser's body cap. So marks get a real
          // last-chance send here and everything else goes to localStorage.
          if (markQueue.current.size > 0) {
            const pendingMarks = Array.from(markQueue.current.values());
            const marksBlob = new Blob([JSON.stringify({ marks: pendingMarks })], { type: 'application/json' });
            try { navigator.sendBeacon(`${API_URL}/assessments/scores`, marksBlob); } catch (_) { /* ignore */ }
          }

          const payload: any = {};
          if (dirty.classes) payload.classes = classes;
          if (dirty.teachers) payload.teachers = teachers;
          if (dirty.catalog) payload.catalog = catalog;
          if (Object.keys(payload).length > 0) {
            // Send individual beacons to matching endpoints
            if (payload.classes) {
              const blob = new Blob(
                [JSON.stringify({ revision: classesRevision.current, classes: payload.classes })],
                { type: 'application/json' }
              );
              try { navigator.sendBeacon(`${API_URL}/classes`, blob); } catch (_) { /* ignore */ }
            }
            if (payload.teachers) {
              const blob = new Blob([JSON.stringify(payload.teachers)], { type: 'application/json' });
              try { navigator.sendBeacon(`${API_URL}/teachers`, blob); } catch (_) { /* ignore */ }
            }
            if (payload.catalog) {
              const blob = new Blob([JSON.stringify(payload.catalog)], { type: 'application/json' });
              try { navigator.sendBeacon(`${API_URL}/catalog`, blob); } catch (_) { /* ignore */ }
            }
          }
        } catch (_) { /* ignore sendBeacon failures */ }
      }

      if (pendingSyncs.current.size > 0 || hasUnsavedChanges) {
        e.preventDefault();
        e.returnValue = "You have unsaved changes. Are you sure you want to leave?";
        return e.returnValue;
      }
    };
    window.addEventListener("beforeunload", handleBeforeUnload);
    return () => window.removeEventListener("beforeunload", handleBeforeUnload);
  }, [hasUnsavedChanges, dirty, classes, teachers, catalog, API_URL]);

  // Ask the server what has changed, and fetch only that.
  //
  // This replaces the timers that used to sit on the three reads. A timer says
  // "look again in five minutes" whether or not anything happened, and looking
  // once costs ~1.4 MB; a counter says "something happened, look" and costs
  // 120 bytes the rest of the time.
  //
  // The two counters are acted on separately and deliberately. `structure` is
  // the only one that can change the classes array, so it is the only one that
  // costs a re-read of the school; `blob` covers teachers, the catalog and the
  // academic years, which are kilobytes, so a teacher rename does not drag the
  // whole school down the wire.
  //
  // Note what is NOT watched: a mark. Marks are rows in public.scores and no
  // counter moves when one is written, so another tab's marks arrive on the
  // next load rather than within a minute. That is the price of not re-reading
  // the school on a timer, and it is the cheap side of the trade: a re-read
  // shipped every mark in the school to see the handful that were new.
  useEffect(() => {
    if (!isAuthenticated || !revisions) return;

    const previous = seenRevisions.current;
    seenRevisions.current = revisions;
    // The first answer describes the load already under way, so it is recorded
    // rather than acted on - otherwise every tab would fetch the school twice.
    if (!previous) return;

    if (previous.blob !== revisions.blob) {
      mutate(`${API_URL}/teachers`);
      mutate(`${API_URL}/catalog`);
    }

    if (previous.structure !== revisions.structure) structureBehind.current = true;

    // Held back while this tab has work of its own that has not settled: the
    // class-sync effect below would refuse the incoming copy anyway, and paying
    // 1.4 MB for a download that is discarded helps nobody. It is not dropped -
    // `structureBehind` keeps it owed, and this effect runs again (it depends on
    // all four of these) the moment the tab is clean.
    if (structureBehind.current && !isSaving && !syncError && !dirty.classes && !dirty.scores) {
      structureBehind.current = false;
      mutate(classesKey);
    }
  }, [revisions, isAuthenticated, isSaving, syncError, dirty.classes, dirty.scores, classesKey]);

  // Sync data from server
  useEffect(() => {
    if (!classesData) return;

    // Once, when the server's copy first arrives: decide what to do with a
    // buffer restored at load, now that its revision is known.
    //
    // A buffer is a copy of the whole classes array, saved when an edit could
    // not reach the server. Pushing it back is only safe while the server still
    // holds that same version. If the server has moved on - another device
    // saved, or this browser was closed long enough for someone else to work -
    // writing the buffer would replace the newer structure with the older one.
    // That is an edit appearing to "come back", and it undoes whatever was done
    // in the meantime. In that case the server's copy wins and the buffer goes.
    if (!bufferChecked.current) {
      bufferChecked.current = true;
      let buffered: string | null = null;
      try {
        buffered = localStorage.getItem(CLASSES_BUFFER_KEY);
      } catch { /* storage unavailable */ }

      if (!buffered) {
        // Nothing pending locally, so what we hold is the server's copy.
        classesRevision.current = classesData.revision;
      } else {
        // Buffers written before the revision was recorded are assumed to be
        // based on what the server holds now, which is how they were treated
        // before this check existed.
        let recorded = NaN;
        try {
          recorded = Number(localStorage.getItem(CLASSES_BUFFER_REVISION_KEY));
        } catch { /* storage unavailable */ }
        const bufferedFrom = Number.isFinite(recorded) && recorded > 0 ? recorded : classesData.revision;

        if (bufferedFrom < classesData.revision) {
          try {
            localStorage.removeItem(CLASSES_BUFFER_KEY);
            localStorage.removeItem(CLASSES_BUFFER_REVISION_KEY);
          } catch { /* storage unavailable */ }
          setDirty(d => ({ ...d, classes: false }));
          lastSynced.current.classes = classesData;
          classesRevision.current = classesData.revision;
          const normalized = normalizeClasses(applyLoadedStudents(classesData.classes, loadedStudents.current));
          setClassesState(normalized);
          localStorage.setItem("school:classes_cache", JSON.stringify(normalized));
          console.warn(
            `Discarded a buffered classes copy based on revision ${bufferedFrom}; the server is at revision ${classesData.revision}.`
          );
          return;
        }

        // The buffer descends from the revision the server is serving, so this
        // save is allowed to build on it.
        classesRevision.current = bufferedFrom;
      }
    }

    // `dirty.classes` is the test for "this tab has edits the server has not
    // seen", and deliberately not the presence of a buffer on disk. A buffer is
    // written for unsent marks as well as for classes edits, so a tab that has
    // only ever entered marks used to hold a buffer and refuse the server's
    // classes for as long as it stayed open - it never picked up a student
    // reallocated in another tab. A buffer restored at load is still respected:
    // restoring one sets dirty.classes, and a buffer older than the server's
    // revision is discarded instead of kept.
    //
    // `!dirty.scores` as well as `!dirty.classes`: while a mark is queued but
    // unsent, the server's copy of classes is the older one, and accepting it
    // would wipe the mark off the screen. (Once 4c serves marks from
    // public.scores this stops mattering, because the server's copy will carry
    // the mark.)
    if (classesData &&
      JSON.stringify(classesData) !== JSON.stringify(lastSynced.current.classes) &&
      (Date.now() - lastUpdate.current.classes > 15000) &&
      !isSaving && !syncError && !dirty.classes && !dirty.scores
    ) {
      lastSynced.current.classes = classesData;
      classesRevision.current = classesData.revision;
      // The merge is applied here and not left to the page's own copy of the
      // fetch, because this is the one place the server's classes replace what
      // is on screen. A scoped read has every class empty, so without it a
      // re-read would blink the page's own class empty and then fill it again.
      const normalized = normalizeClasses(applyLoadedStudents(classesData.classes, loadedStudents.current));
      setClassesState(normalized);
      localStorage.setItem("school:classes_cache", JSON.stringify(normalized));
    }
  }, [classesData, isSaving, syncError, dirty.classes, dirty.scores]);

  useEffect(() => {
    const hasBuffer = !!localStorage.getItem("school:teachers_buffer");
    if (teachersData &&
      teachersData !== lastSynced.current.teachers &&
      (Date.now() - lastUpdate.current.teachers > 15000) &&
      !isSaving && !syncError && !hasBuffer && !dirty.teachers
    ) {
      lastSynced.current.teachers = teachersData;
      setTeachersState(teachersData);
      localStorage.setItem("school:teachers", JSON.stringify(teachersData));
      localStorage.setItem("school:teachers_cache", JSON.stringify(teachersData));
    }
  }, [teachersData, isSaving, syncError, dirty.teachers]);

  useEffect(() => {
    const hasBuffer = !!localStorage.getItem("school:catalog_buffer");
    if (catalogData &&
      catalogData !== lastSynced.current.catalog &&
      (Date.now() - lastUpdate.current.catalog > 15000) &&
      !isSaving && !syncError && !hasBuffer && !dirty.catalog
    ) {
      lastSynced.current.catalog = catalogData;
      setCatalogState(catalogData);
      localStorage.setItem("school:catalog_cache", JSON.stringify(catalogData));
    }
  }, [catalogData, isSaving, syncError, dirty.catalog]);

  // Helper to persist data to the server
  const syncToServer = async (endpoint: string, data: any, mutateKey: string | null, category: 'classes' | 'teachers' | 'catalog') => {
    const syncId = `${category}-${Date.now()}`;
    pendingSyncs.current.add(syncId);
    setIsSaving(true);
    setSyncError(null);

    try {
      const response = await fetch(`${API_URL}${endpoint}`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        // A classes save names the revision its copy was edited from, so the
        // server can tell a save built on current data from one built on a copy
        // that has since been superseded, and refuse the second.
        body: JSON.stringify(
          category === 'classes' ? { revision: classesRevision.current, classes: data } : data
        ),
      });

      if (!response.ok) {
        let errorDetails = '';
        try {
          const errorJson = await response.json();
          errorDetails = errorJson.details || errorJson.error || '';
        } catch (e) {
          errorDetails = await response.text();
        }
        throw new Error(`HTTP ${response.status}: ${errorDetails}`);
      }

      // Every one of these endpoints rewrites school_state, so every one of them
      // moves the revision on and reports where it landed. Adopting it here is
      // what keeps the guard meaning "another session changed this" rather than
      // "this tab changed something else a moment ago".
      //
      // The body is read once, because a Response can only be read once, and both
      // things this needs come from the same payload.
      const payload = await response.json().catch(() => null);
      adoptRevisionFromPayload(payload, classesRevision);

      // A classes save can commit only part of what it was given. The structure is
      // written entity by entity, and an entity another session changed since this
      // tab loaded is left alone rather than overwritten, so the save reports back
      // the ones it could not write. That has to be said out loud: everything else
      // in the save did commit, so staying silent here would look like the whole
      // change landed, and the user would have no reason to reload and retry.
      if (category === 'classes') {
        const conflicts = payload && typeof payload === 'object' && !Array.isArray(payload)
          ? (payload as { conflicts?: unknown }).conflicts
          : undefined;
        setSaveWarning(Array.isArray(conflicts) && conflicts.length > 0
          ? `Saved, except for ${conflicts.join('; ')}, which changed in another session. Reload the page to get the other change, then make those edits again. Marks for anything that was not saved will be refused until then.`
          : null);
      }

      // The SWR cache mirrors what the endpoint answers with, so classes are
      // cached wrapped in their revision, the same shape GET returns.
      const cached = category === 'classes'
        ? { revision: classesRevision.current, classes: data }
        : data;
      lastSynced.current[category] = cached;
      lastUpdate.current[category] = Date.now();
      localStorage.removeItem(`school:${category}_buffer`);
      if (category === 'classes') localStorage.removeItem(CLASSES_BUFFER_REVISION_KEY);
      // Seed the SWR cache with the payload we just persisted instead of
      // revalidating. A revalidate issues another full-blob read and download
      // of data we already have, doubling the cost of every save.
      //
      // Skipped when there is no key yet: the classes read is held for a tick
      // while a page declares its scope, and there is nothing cached to seed
      // before it is made.
      if (mutateKey) await mutate(mutateKey, cached, { revalidate: false });
      setSyncError(null);
    } catch (e) {
      const message = e instanceof Error ? e.message : String(e);
      console.error(`Failed to sync ${endpoint}:`, e);
      // A save refused by the revision guard is not a connection problem, and
      // no number of retries will make it succeed: the copy it is built on is
      // out of date. Say so rather than blaming the network.
      setSyncError(message.includes('another session')
        ? 'This change was made against an older copy of the school data and was not saved. Reload the page to get the latest data, then make the change again.'
        : `Failed to save ${category}. Please check your connection.`);
      throw e;
    } finally {
      pendingSyncs.current.delete(syncId);
      if (pendingSyncs.current.size === 0) {
        setIsSaving(false);
      }
    }
  };

  const classSaveQueue = useRef(Promise.resolve());
  const persistClassesImmediately = useCallback((nextClasses: ClassItem[]) => {
    classSaveQueue.current = classSaveQueue.current
      .catch(() => undefined)
      // `classesKey` and not `${API_URL}/classes`: the read in flight is the one
      // this tab is holding, and seeding the other key would leave the copy on
      // screen - the scoped one - as the server's answer, so the next comparison
      // would read this save as somebody else's change.
      .then(() => syncToServer('/classes', nextClasses, classesKey, 'classes'));
    return classSaveQueue.current;
  }, [syncToServer, classesKey]);

  const queueMark = useCallback((mark: QueuedMark) => {
    markQueue.current.set(markKey(mark), mark);
    // Guarded so re-typing into the same field does not re-render the tree.
    setDirty((d) => (d.scores ? d : { ...d, scores: true }));
  }, []);

  // Send everything queued as one batch. The map is drained before the request
  // rather than after, so marks typed while it is in flight queue into a fresh
  // map and go out in the next batch instead of being dropped.
  const flushMarks = useCallback(() => {
    markSaveQueue.current = markSaveQueue.current
      .catch(() => undefined)
      .then(async () => {
        if (markQueue.current.size === 0) return;
        const batch = Array.from(markQueue.current.values());
        markQueue.current.clear();

        try {
          const response = await fetch(`${API_URL}/assessments/scores`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ marks: batch }),
          });
          if (!response.ok) {
            const payload = await response.json().catch(() => null);
            const message = payload && typeof payload === 'object' && 'error' in payload
              ? String((payload as { error?: unknown }).error)
              : `HTTP ${response.status}`;
            // A 409 means some mark's student or assessment has no row to attach
            // to yet: the structural save that creates it has not landed, or was
            // refused as a conflict. Retrying is right - it resolves once that
            // save goes through - but it is worth seeing in the console.
            throw new Error(message);
          }
        } catch (error) {
          // Put the batch back so a failed send is a retry, not a lost mark. A
          // mark retyped during the request is already in the map and is left
          // alone, because its value is newer than the one being retried.
          batch.forEach((mark) => {
            const key = markKey(mark);
            if (!markQueue.current.has(key)) markQueue.current.set(key, mark);
          });
          throw error;
        }

        // Only clear the flag if the queue is genuinely empty; a mark typed
        // during the request has just set it again.
        if (markQueue.current.size === 0) {
          setDirty((d) => (d.scores ? { ...d, scores: false } : d));
        }
      });
    return markSaveQueue.current;
  }, []);

  // Update local classes without calling them "changed". A mark changes the
  // classes array in memory - that is how every report and marksheet reads it -
  // but it must not mark the blob dirty, or the next Save would rewrite the whole
  // school_state row and we would be back to one full-blob write per marksheet.
  // The mark itself travels to public.scores through flushMarks. lastUpdate is
  // still bumped so the server-push effect below does not overwrite the edit
  // before it has been sent.
  const setClassesFromMark = useCallback((updater: React.SetStateAction<ClassItem[]>) => {
    lastUpdate.current.classes = Date.now();
    setClassesState(updater);
  }, []);

  const setClasses = useCallback((updater: React.SetStateAction<ClassItem[]>) => {
    setDirty(d => ({ ...d, classes: true }));
    lastUpdate.current.classes = Date.now();
    setClassesState(updater);
  }, []);

  const setTeachers = useCallback((updater: React.SetStateAction<Teacher[]>) => {
    setDirty(d => ({ ...d, teachers: true }));
    setTeachersState((prev) => {
      const next = typeof updater === 'function' ? (updater as any)(prev) : updater;
      localStorage.setItem("school:teachers_buffer", JSON.stringify(next));
      lastUpdate.current.teachers = Date.now();
      localStorage.setItem("school:teachers", JSON.stringify(next));
      return next;
    });
  }, []);

  const setCatalog = useCallback((updater: React.SetStateAction<Record<string, SubjectCategory>>) => {
    setDirty(d => ({ ...d, catalog: true }));
    setCatalogState((prev) => {
      const next = typeof updater === 'function' ? (updater as any)(prev) : updater;
      localStorage.setItem("school:catalog_buffer", JSON.stringify(next));
      lastUpdate.current.catalog = Date.now();
      return next;
    });
  }, []);

  // Academic years setters
  const setAcademicYears = useCallback((updater: AcademicYear[] | ((prev: AcademicYear[]) => AcademicYear[])) => {
    setAcademicYearsState((prev) => {
      const next = typeof updater === 'function' ? updater(prev) : updater;
      return next;
    });
  }, []);

  const setCurrentAcademicYearId = useCallback((id: string) => {
    setCurrentAcademicYearIdState(id);
  }, []);

  const setCurrentTermId = useCallback((id: string) => {
    setCurrentTermIdState(id);
  }, []);

  const saveChanges = useCallback(async () => {
    setIsSaving(true);
    setSyncError(null);
    try {
      if (dirty.classes) {
        // Route through the same queue as persistClassesImmediately so two
        // concurrent read-modify-write cycles can never interleave. Interleaved
        // writes are rejected by the revision guard and surface as
        // "The data changed in another session" errors.
        await persistClassesImmediately(classes);
      }
      if (dirty.scores) {
        // Marks go to public.scores as a batch of single-row writes. They do not
        // touch school_state, so this can run alongside a classes save without
        // the two colliding on the blob's revision guard - which is the whole
        // point of the split.
        await flushMarks();
      }
      if (dirty.teachers) {
        await syncToServer('/teachers', teachers, `${API_URL}/teachers`, 'teachers');
      }
      if (dirty.catalog) {
        await syncToServer('/catalog', catalog, `${API_URL}/catalog`, 'catalog');
      }
      // `scores` is deliberately not cleared here: flushMarks clears it only
      // once the queue is empty, so a mark typed mid-flush keeps it set and is
      // picked up by the next pass.
      setDirty(d => ({ ...d, classes: false, teachers: false, catalog: false }));
      setSyncError(null);
    } catch (e) {
      console.error('Failed to save changes:', e);
      // A refused save has already been described by syncToServer, and its
      // explanation - that the copy being saved is out of date - is the one the
      // user needs. Overwriting it with "please try again" invites a retry that
      // cannot work.
      setSyncError((previous) => previous ?? 'Failed to save some changes. Please try again.');
    } finally {
      setIsSaving(false);
    }
  }, [classes, teachers, catalog, dirty, persistClassesImmediately, flushMarks]);

  // Crash-recovery buffer for local edits. This used to run inside the setClasses
  // state updater, which meant stringifying the whole ~900 KB classes array and
  // writing it to localStorage synchronously on every keystroke. During mark
  // entry that blocked the main thread on each keypress. Throttling it keeps the
  // same recovery guarantee (the unload handler flushes synchronously) without
  // paying the cost per keystroke.
  useEffect(() => {
    if (!dirty.classes && !dirty.scores) return;
    const timer = setTimeout(() => {
      try {
        writeClassesBuffer(classes, classesRevision.current);
      } catch { /* storage full or unavailable */ }
    }, 1000);
    return () => clearTimeout(timer);
  }, [classes, dirty.classes, dirty.scores]);

  // There is deliberately no auto-save here. It used to fire a few seconds after
  // any edit, which meant every keystroke in the marksheet eventually rewrote the
  // whole ~900 KB classes blob for no reason, and a project that refused writes
  // was retried in a loop. Saving is now explicit: the Save button in the top
  // bar, or one of the per-page save buttons, calls saveChanges() directly. The
  // unload handler below still flushes the buffers on close, so nothing typed is
  // lost by navigating away - but work in a tab left open is only saved when
  // someone presses Save.

  // One-time migration: rename legacy A-Level subject names to the canonical
  // UACE names so existing data lines up with the new subject structure.
  // (Computer Science -> Subsidiary Computer, Sub-Mathematics -> Subsidiary Mathematics)
  useEffect(() => {
    if (!isHydrated || classes.length === 0) return;

    const LEGACY_RENAMES: Record<string, string> = {
      'Computer Science': 'Subsidiary Computer',
      'Sub-Mathematics': 'Subsidiary Mathematics',
    };
    const rename = (name: string) => LEGACY_RENAMES[name] ?? name;

    let needsMigration = false;

    const updatedClasses = classes.map((cls) => {
      if (cls.level !== 'A') return cls;

      const streams = cls.streams.map((stream) => {
        let changed = false;

        // Rename stream subjects and dedupe by name (in case a legacy and
        // canonical name both existed).
        const seenSubjectNames = new Set<string>();
        const subjects = stream.subjects
          .map((sub) => {
            const renamed = sub.name ? rename(sub.name) : sub.name;
            if (renamed !== sub.name) changed = true;
            return { ...sub, name: renamed };
          })
          .filter((sub) => {
            if (seenSubjectNames.has(sub.name)) {
              changed = true;
              return false;
            }
            seenSubjectNames.add(sub.name);
            return true;
          });

        // Rename student subject lists.
        const students = stream.students.map((student) => {
          const nextSubjects = student.subjects?.map(rename);
          const nextOptional = student.optionalSubjects?.map(rename);
          const dedupedSubjects = nextSubjects ? Array.from(new Set(nextSubjects)) : nextSubjects;
          const dedupedOptional = nextOptional ? Array.from(new Set(nextOptional)) : nextOptional;
          if (
            JSON.stringify(dedupedSubjects) !== JSON.stringify(student.subjects) ||
            JSON.stringify(dedupedOptional) !== JSON.stringify(student.optionalSubjects)
          ) {
            changed = true;
          }
          return {
            ...student,
            subjects: dedupedSubjects,
            optionalSubjects: dedupedOptional,
          };
        });

        if (changed) needsMigration = true;
        return { ...stream, subjects, students };
      });

      return { ...cls, streams };
    });

    if (needsMigration) {
      console.log('[SchoolDataContext] Migrating legacy A-Level subject names...');
      setClasses(updatedClasses);
      setTimeout(() => {
        saveChanges().catch((e) => console.error('Post-migration save failed:', e));
      }, 150);
    }
  }, [classes, isHydrated, setClasses, saveChanges]);

  // GLOBAL migration: assign current academic year/term to any assessments
  // missing them, or whose year/term reference no longer exists in the shared
  // academic years list (e.g. IDs generated on a different client). Runs on
  // EVERY page so teacher dashboard users also get fixed data.
  useEffect(() => {
    if (!currentAcademicYearId || !currentTermId || classes.length === 0) return;
    if (!isHydrated) return;

    const years = Array.isArray(academicYears) ? academicYears : [];
    const validYearIds = new Set(years.map((y) => y.id));
    const validTermIds = new Set(
      years.flatMap((y) => (Array.isArray(y.terms) ? y.terms.map((t) => t.id) : []))
    );

    let needsMigration = false;
    const updatedClasses = classes.map((cls) => {
      const assessments = cls.assessments || [];
      const migratedAssessments = assessments.map((a) => {
        const missing = !a.academicYearId || !a.termId;
        const orphaned = (a.academicYearId && !validYearIds.has(a.academicYearId)) ||
          (a.termId && !validTermIds.has(a.termId));

        if (missing || orphaned) {
          needsMigration = true;
          return {
            ...a,
            academicYearId: currentAcademicYearId,
            termId: currentTermId
          };
        }
        return a;
      });
      return {
        ...cls,
        assessments: migratedAssessments
      };
    });

    if (needsMigration) {
      console.log('[SchoolDataContext] Migrating assessments with missing/orphaned academicYearId/termId...');
      setClasses(updatedClasses);
      // Immediately flush to server for durability
      setTimeout(() => {
        saveChanges().catch((e) => console.error('Post-migration save failed:', e));
      }, 150);
    }
  }, [classes, academicYears, currentAcademicYearId, currentTermId, setClasses, saveChanges, isHydrated]);

  const addTeacher = useCallback(async (teacher: { name: string; email?: string; initials?: string; password?: string }) => {
    const email = teacher.email?.trim();
    if (!email) {
      throw new Error('An email address is required to create a teacher login.');
    }

    const provisionResponse = await fetch(`${API_URL}/teachers/provision`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        name: teacher.name,
        email,
        password: teacher.password || 'password123',
      }),
    });
    if (!provisionResponse.ok) {
      const result = await provisionResponse.json().catch(() => ({}));
      throw new Error(result.error || 'Could not create the teacher login.');
    }

    const id = makeId('t');
    const nextTeacher: Teacher = { id, password: 'password123', ...teacher, email };
    setTeachers((prev) => [...prev, nextTeacher]);
    return id;
  }, [setTeachers]);

  const editTeacher = useCallback(async (id: string, updates: { name?: string; email?: string; initials?: string; password?: string }) => {
    const existingTeacher = teachers.find((teacher) => teacher.id === id);
    const email = updates.email?.trim() || existingTeacher?.email?.trim();

    // A supplied password is an explicit request to create/reset the login.
    if (updates.password && email && existingTeacher) {
      const provisionResponse = await fetch(`${API_URL}/teachers/provision`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          name: updates.name?.trim() || existingTeacher.name,
          email,
          password: updates.password,
        }),
      });
      if (!provisionResponse.ok) {
        const result = await provisionResponse.json().catch(() => ({}));
        throw new Error(result.error || 'Could not update the teacher login.');
      }
    }
    setTeachers((prev) => prev.map((teacher) => (teacher.id === id ? { ...teacher, ...updates } : teacher)));
  }, [teachers, setTeachers]);

  const removeTeacher = useCallback((id: string) => {
    setTeachers((prev) => prev.filter((teacher) => teacher.id !== id));
    setClasses((prev) =>
      prev.map((cls) => ({
        ...cls,
        streams: cls.streams.map((stream) => ({
          ...stream,
          classTeacherId: stream.classTeacherId === id ? undefined : stream.classTeacherId,
          subjects: stream.subjects.map((subject) => (
            subject.teacherId === id ? { ...subject, teacherId: undefined } : subject
          )),
        })),
      }))
    );
  }, [setClasses, setTeachers]);

  const setCategory = useCallback((subject: string, category: SubjectCategory, level?: 'O' | 'A') => {
    if (!subject) return;
    const key = level ? `${level}:${subject}` : subject;
    setCatalog((prev) => ({ ...prev, [key]: category }));
  }, [setCatalog]);

  const addSubjectToStream = useCallback((
    classIndex: number,
    streamName: string,
    subject: string,
    teacherId?: string,
    initials?: string,
    category: SubjectCategory = 'optional',
    customPapers?: string[]
  ) => {
    if (!subject) return;
    setClasses((prev) => prev.map((cls, index) => {
      if (index !== classIndex) return cls;

      let papers: string[] | undefined = customPapers;
      if (!papers && cls.level === 'A' && ALEVEL_SUBJECTS_CONFIG[subject]) {
        papers = ALEVEL_SUBJECTS_CONFIG[subject].papers;
      }

      return {
        ...cls,
        streams: cls.streams.map((stream) => {
          if (stream.name !== streamName) return stream;
          if (stream.subjects.some((entry) => toSubjectName(entry) === subject)) return stream;
          return {
            ...stream,
            subjects: [...stream.subjects, { name: subject, teacherId: teacherId || undefined, initials, category, papers }],
          };
        }),
      };
    }));
    setCategory(subject, category);
  }, [setCategory, setClasses]);

  const addSubjectToAllStreams = useCallback((
    subject: string,
    teacherId?: string,
    initials?: string,
    category: SubjectCategory = 'optional'
  ) => {
    if (!subject) return;
    setClasses((prev) => prev.map((cls) => ({
      ...cls,
      streams: cls.streams.map((stream) => (
        stream.subjects.some((entry) => toSubjectName(entry) === subject)
          ? stream
          : { ...stream, subjects: [...stream.subjects, { name: subject, teacherId, initials, category }] }
      )),
    })));
  }, [setClasses]);

  const removeSubjectFromStream = useCallback((classIndex: number, streamName: string, subjectIndex: number) => {
    setClasses((prev) => prev.map((cls, index) => {
      if (index !== classIndex) return cls;
      return {
        ...cls,
        streams: cls.streams.map((stream) => {
          if (stream.name !== streamName) return stream;
          const removedSubject = stream.subjects[subjectIndex];
          const removedName = removedSubject ? toSubjectName(removedSubject) : null;
          return {
            ...stream,
            subjects: stream.subjects.filter((_, idx) => idx !== subjectIndex),
            students: stream.students.map((student) => ({
              ...student,
              optionalSubjects: removedName ? student.optionalSubjects.filter((name) => name !== removedName) : student.optionalSubjects,
              subjects: removedName ? student.subjects.filter((name) => name !== removedName) : student.subjects,
            })),
          };
        }),
      };
    }));
  }, [setClasses]);

  const updateSubjectInStream = useCallback(async (classIndex: number, streamName: string, subjectIndex: number, updates: Partial<SubjectEntry>) => {
    const selectedClass = classes[classIndex];
    if (!selectedClass) return;
    const stream = selectedClass.streams.find(s => s.name === streamName);
    if (!stream) return;
    const subject = stream.subjects[subjectIndex];
    if (!subject) return;

    const oldName = subject.name;
    const nextName = (updates.name ?? oldName).trim();
    const nextPapers = updates.papers ?? subject.papers;

    // Assigning a teacher is the only edit here that the server can persist on
    // its own: /assignments/teacher writes that one field against a fresh read
    // of the state, so it cannot drop anything else. When that is all this call
    // changes, keeping the blob dirty would rewrite the whole ~900 KB classes
    // array for a change that is already stored.
    const teacherOnly = Object.keys(updates).every((key) => key === 'teacherId' || key === 'initials')
      && (updates.teacherId !== undefined || updates.initials !== undefined);

    const persistLocal = teacherOnly ? setClassesFromMark : setClasses;
    persistLocal((prev) => {
      const next = prev.map((cls, index) => {
        if (index !== classIndex) return cls;

        const renamedSubjectName = updates.name ? updates.name.trim() : oldName;

        return {
          ...cls,
          streams: cls.streams.map((stream) => {
            if (stream.name !== streamName) return stream;
            return {
              ...stream,
              subjects: stream.subjects.map((subject, idx) => {
                if (idx !== subjectIndex) return subject;
                const subjectEntry = typeof subject === 'string' ? { name: subject } : subject;
                return {
                  ...subjectEntry,
                  ...updates,
                  name: renamedSubjectName || subjectEntry.name,
                  papers: nextPapers ?? subjectEntry.papers,
                };
              }),
              students: stream.students.map((student) => ({
                ...student,
                optionalSubjects: student.optionalSubjects.map((name) => name === oldName ? renamedSubjectName : name),
                subjects: student.subjects.map((name) => name === oldName ? renamedSubjectName : name),
              })),
            };
          }),
          assessments: (cls.assessments ?? []).map((assessment) => {
            const nextSubjectScores = { ...(assessment.subjectScores ?? {}) };
            if (oldName !== renamedSubjectName && nextSubjectScores[oldName]) {
              const value = nextSubjectScores[oldName];
              delete nextSubjectScores[oldName];
              nextSubjectScores[renamedSubjectName] = value;
            }

            const nextPaperScores = { ...(assessment.paperScores ?? {}) };
            if (oldName !== renamedSubjectName && nextPaperScores[oldName]) {
              const value = nextPaperScores[oldName];
              delete nextPaperScores[oldName];
              nextPaperScores[renamedSubjectName] = value;
            }

            if (nextPapers && nextPaperScores[renamedSubjectName]) {
              const allowed = new Set(nextPapers);
              nextPaperScores[renamedSubjectName] = Object.fromEntries(
                Object.entries(nextPaperScores[renamedSubjectName]).filter(([paperName]) => allowed.has(paperName))
              );
            }

            return {
              ...assessment,
              subjectScores: nextSubjectScores,
              paperScores: nextPaperScores,
            };
          }),
        };
      });
      return next;
    });

    if (updates.teacherId !== undefined || updates.initials !== undefined) {
      try {
        const response = await fetch(`${API_URL}/assignments/teacher`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            type: 'subject',
            className: selectedClass.name,
            streamName,
            subjectName: oldName,
            teacherId: updates.teacherId,
            initials: updates.initials
          })
        });
        if (!response.ok) {
          console.error('Failed to update subject teacher remotely:', response.statusText);
          // The targeted write did not land, so put the edit back on the blob
          // path instead of leaving it stranded in this tab.
          setDirty(d => ({ ...d, classes: true }));
        } else {
          await adoptRevision(response, classesRevision);
        }
      } catch (e) {
        console.error('Failed to update subject teacher remotely:', e);
        setDirty(d => ({ ...d, classes: true }));
      }
    }

    if (updates.name && nextName !== oldName) {
      setCatalog((prev) => {
        const nextCatalog = { ...prev };
        if (prev[oldName]) {
          nextCatalog[nextName] = prev[oldName];
          delete nextCatalog[oldName];
        }
        return nextCatalog;
      });
    }
  }, [classes, setClasses, setClassesFromMark, setCatalog, API_URL]);

  const addStudentToStream = useCallback((classIndex: number, streamName: string, student: Omit<Student, 'id' | 'subjects'> & { subjects?: string[] }) => {
    setClasses((prev) => prev.map((cls, index) => {
      if (index !== classIndex) return cls;
      return {
        ...cls,
        streams: cls.streams.map((stream) => {
          if (stream.name !== streamName) return stream;
          const streamSubjectNames = stream.subjects.map(toSubjectName);
          const nextStudent: Student = {
            id: makeId('stu'),
            studentID: student.studentID ?? '',
            firstName: student.firstName ?? '',
            secondName: student.secondName ?? '',
            otherNames: student.otherNames ?? '',
            gender: student.gender === 'Female' ? 'Female' : 'Male',
            optionalSubjects: (student.optionalSubjects ?? []).filter(Boolean),
            subjects: student.subjects ?? streamSubjectNames,
          };
          return { ...stream, students: [...stream.students, nextStudent] };
        }),
      };
    }));
  }, [setClasses]);

  const editStudentInStream = useCallback(async (classIndex: number, streamName: string, studentIndex: number, updates: Partial<Student>) => {
    const selectedClass = classes[classIndex];
    if (!selectedClass) return;
    const stream = selectedClass.streams.find(s => s.name === streamName);
    if (!stream) return;
    const student = stream.students[studentIndex];
    if (!student) return;

    // /students/update persists exactly these two fields, against a fresh read,
    // so when they are the only thing this call changes there is nothing left
    // for the blob to carry and no reason to rewrite it. `subjects` has to be
    // present for that: without it the local copy falls back to the whole stream
    // subject list while the server keeps the student's own list, and only the
    // blob save makes the two agree.
    const subjectsOnly = updates.subjects !== undefined
      && Object.keys(updates).every((key) => key === 'subjects' || key === 'optionalSubjects');

    const persistLocal = subjectsOnly ? setClassesFromMark : setClasses;
    persistLocal((prev) => {
      const next = prev.map((cls, index) => {
        if (index !== classIndex) return cls;
        return {
          ...cls,
          streams: cls.streams.map((stream) => {
            if (stream.name !== streamName) return stream;
            const streamSubjectNames = stream.subjects.map(toSubjectName);
            return {
              ...stream,
              students: stream.students.map((student, idx) => (
                idx !== studentIndex
                  ? student
                  : {
                    ...student,
                    ...updates,
                    optionalSubjects: updates.optionalSubjects ?? student.optionalSubjects,
                    subjects: updates.subjects ?? streamSubjectNames,
                  }
              )),
            };
          }),
        };
      });
      return next;
    });

    if (updates.optionalSubjects !== undefined || updates.subjects !== undefined) {
      try {
        const response = await fetch(`${API_URL}/students/update`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            studentId: student.id,
            subjects: updates.subjects ?? student.subjects,
            optionalSubjects: updates.optionalSubjects ?? student.optionalSubjects
          })
        });
        if (!response.ok) {
          console.error('Failed to update student subjects remotely:', response.statusText);
          // The targeted write did not land, so put the edit back on the blob
          // path instead of leaving it stranded in this tab.
          setDirty(d => ({ ...d, classes: true }));
        } else {
          // The reallocation went in against the blob, so this tab's copy of the
          // school is one revision behind until it takes the new number. Without
          // this the save that follows - the save that would persist everything
          // else the teacher has done - is refused as if another session had
          // changed the data.
          await adoptRevision(response, classesRevision);
        }
      } catch (e) {
        console.error('Failed to update student subjects remotely:', e);
        setDirty(d => ({ ...d, classes: true }));
      }
    }
  }, [classes, setClasses, setClassesFromMark, API_URL]);

  const removeStudentFromStream = useCallback((classIndex: number, streamName: string, studentIndex: number) => {
    setClasses((prev) => prev.map((cls, index) => {
      if (index !== classIndex) return cls;
      return {
        ...cls,
        streams: cls.streams.map((stream) => (
          stream.name !== streamName
            ? stream
            : { ...stream, students: stream.students.filter((_, idx) => idx !== studentIndex) }
        )),
      };
    }));
  }, [setClasses]);

  const importStudentsToStream = useCallback((classIndex: number, streamName: string, studentsToImport: Array<Partial<Student>>) => {
    setClasses((prev) => prev.map((cls, index) => {
      if (index !== classIndex) return cls;
      return {
        ...cls,
        streams: cls.streams.map((stream) => {
          if (stream.name !== streamName) return stream;
          const streamSubjectNames = stream.subjects.map(toSubjectName);
          const imported: Student[] = studentsToImport.map((student) => ({
            id: student.id ?? makeId('stu'),
            studentID: student.studentID ?? '',
            firstName: student.firstName ?? '',
            secondName: student.secondName ?? '',
            otherNames: student.otherNames ?? '',
            gender: (student.gender === 'Female' ? 'Female' : 'Male') as 'Male' | 'Female',
            optionalSubjects: Array.isArray(student.optionalSubjects) ? student.optionalSubjects.filter(Boolean) as string[] : [],
            subjects: Array.isArray(student.subjects) && student.subjects.length > 0 ? student.subjects as string[] : streamSubjectNames,
          }));
          return { ...stream, students: [...stream.students, ...imported] };
        }),
      };
    }));
  }, [setClasses]);

  const setClassTeacher = useCallback(async (classIndex: number, streamName: string, teacherId: string | null) => {
    const selectedClass = classes[classIndex];
    if (!selectedClass) return;

    // The class teacher is a single field, and /assignments/teacher writes it
    // against a fresh read, so this needs no blob save behind it.
    setClassesFromMark((prev) => {
      const next = prev.map((cls, index) => {
        if (index !== classIndex) return cls;
        return {
          ...cls,
          streams: cls.streams.map((stream) => (
            stream.name !== streamName ? stream : { ...stream, classTeacherId: teacherId || undefined }
          )),
        };
      });
      return next;
    });

    try {
      const response = await fetch(`${API_URL}/assignments/teacher`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          type: 'class',
          className: selectedClass.name,
          streamName,
          teacherId
        })
      });
      if (!response.ok) {
        console.error('Failed to update class teacher remotely:', response.statusText);
        // The targeted write did not land, so put the edit back on the blob path
        // instead of leaving it stranded in this tab.
        setDirty(d => ({ ...d, classes: true }));
      } else {
        await adoptRevision(response, classesRevision);
      }
    } catch (e) {
      console.error('Failed to update class teacher remotely:', e);
      setDirty(d => ({ ...d, classes: true }));
    }
  }, [classes, setClassesFromMark, API_URL]);

  const addAssessmentToClass = useCallback((
    classIndex: number,
    assessment: Omit<Assessment, 'id' | 'scores' | 'subjectScores'> & Partial<Pick<Assessment, 'scores' | 'subjectScores'>>
  ) => {
    const id = makeId('asm');
    const nextAssessment: Assessment = {
      id,
      name: assessment.name,
      date: assessment.date,
      maxScore: assessment.maxScore,
      academicYearId: assessment.academicYearId || currentAcademicYearId,
      termId: assessment.termId || currentTermId,
      scores: assessment.scores ?? {},
      subjectScores: assessment.subjectScores ?? {},
    };
    const nextClasses = classes.map((cls, index) => (
      index !== classIndex ? cls : { ...cls, assessments: [...(cls.assessments ?? []), nextAssessment] }
    ));
    setClasses(nextClasses);
    persistClassesImmediately(nextClasses).catch((error) => {
      console.warn('Assessment creation sync failed; the buffered save will retry:', error);
    });
    return id;
  }, [classes, setClasses, persistClassesImmediately, currentAcademicYearId, currentTermId]);

  const removeAssessmentFromClass = useCallback((classIndex: number, assessmentId: string) => {
    const nextClasses = classes.map((cls, index) => (
      index !== classIndex ? cls : { ...cls, assessments: (cls.assessments ?? []).filter((assessment) => assessment.id !== assessmentId) }
    ));
    setClasses(nextClasses);
    persistClassesImmediately(nextClasses).catch((error) => {
      console.warn('Assessment deletion sync failed; the buffered save will retry:', error);
    });
  }, [classes, setClasses, persistClassesImmediately]);

  const setScoreForAssessment = useCallback((classIndex: number, assessmentId: string, studentId: string, score: number | null) => {
    setClassesFromMark((prev) => prev.map((cls, index) => {
      if (index !== classIndex) return cls;
      return {
        ...cls,
        assessments: (cls.assessments ?? []).map((assessment) => (
          assessment.id !== assessmentId
            ? assessment
            : { ...assessment, scores: { ...assessment.scores, [studentId]: score } }
        )),
      };
    }));
    // Local state only. The mark is queued for public.scores and the classes
    // blob is left alone - a mark is one ~60 byte row, so sending it by
    // rewriting the ~900 KB school_state row (what this used to do, 3s later,
    // through dirty.classes) is the write amplification this migration removes.
    queueMark({ assessmentId, studentId, type: 'general', score });
  }, [setClassesFromMark, queueMark]);

  const setSubjectScoreForAssessment = useCallback((classIndex: number, assessmentId: string, subjectName: string, studentId: string, score: number | null) => {
    setClassesFromMark((prev) => prev.map((cls, index) => {
      if (index !== classIndex) return cls;
      return {
        ...cls,
        assessments: (cls.assessments ?? []).map((assessment) => (
          assessment.id !== assessmentId
            ? assessment
            : {
              ...assessment,
              subjectScores: {
                ...(assessment.subjectScores ?? {}),
                [subjectName]: {
                  ...((assessment.subjectScores ?? {})[subjectName] ?? {}),
                  [studentId]: score,
                },
              },
            }
        )),
      };
    }));
    queueMark({ assessmentId, studentId, type: 'subject', subjectName, score });
  }, [setClassesFromMark, queueMark]);

  const setPaperScoreForAssessment = useCallback((classIndex: number, assessmentId: string, subjectName: string, paperName: string, studentId: string, score: number | null) => {
    setClassesFromMark((prev) => prev.map((cls, index) => {
      if (index !== classIndex) return cls;
      return {
        ...cls,
        assessments: (cls.assessments ?? []).map((assessment) => (
          assessment.id !== assessmentId
            ? assessment
            : {
              ...assessment,
              paperScores: {
                ...(assessment.paperScores ?? {}),
                [subjectName]: {
                  ...((assessment.paperScores ?? {})[subjectName] ?? {}),
                  [paperName]: {
                    ...(((assessment.paperScores ?? {})[subjectName] ?? {})[paperName] ?? {}),
                    [studentId]: score,
                  },
                },
              },
            }
        )),
      };
    }));
    // See setScoreForAssessment: the mark goes to public.scores, not the blob.
    queueMark({ assessmentId, studentId, type: 'paper', subjectName, paperName, score });
  }, [setClassesFromMark, queueMark]);

  const updateAssessmentInClass = useCallback((classIndex: number, assessmentId: string, updates: Partial<Assessment>) => {
    const nextClasses = classes.map((cls, index) => {
      if (index !== classIndex) return cls;
      return {
        ...cls,
        assessments: (cls.assessments ?? []).map((assessment) => (
          assessment.id !== assessmentId ? assessment : { ...assessment, ...updates }
        )),
      };
    });
    setClasses(nextClasses);
    persistClassesImmediately(nextClasses).catch((error) => {
      console.warn('Assessment update sync failed; the buffered save will retry:', error);
    });
  }, [classes, setClasses, persistClassesImmediately]);

  const getAssessmentReportsForClass = useCallback((classIndex: number) => {
    const selectedClass = classes[classIndex];
    if (!selectedClass) return [];
    const totalStudents = selectedClass.streams.reduce((sum, stream) => sum + stream.students.length, 0);
    return (selectedClass.assessments ?? []).map((assessment) => {
      // Marks live in three places: the legacy general map, per-subject maps, and
      // (A-Level) per-paper maps. All three count towards the summary.
      const numericScores: number[] = [];
      const scoredStudents = new Set<string>();
      const collect = (studentId: string, value: number | null | undefined) => {
        if (typeof value !== 'number') return;
        numericScores.push(value);
        scoredStudents.add(studentId);
      };

      Object.entries(assessment.scores ?? {}).forEach(([studentId, value]) => collect(studentId, value));
      Object.values(assessment.subjectScores ?? {}).forEach((byStudent) => {
        Object.entries(byStudent ?? {}).forEach(([studentId, value]) => collect(studentId, value));
      });
      Object.values(assessment.paperScores ?? {}).forEach((byPaper) => {
        Object.values(byPaper ?? {}).forEach((byStudent) => {
          Object.entries(byStudent ?? {}).forEach(([studentId, value]) => collect(studentId, value));
        });
      });

      const average = numericScores.length > 0 ? numericScores.reduce((sum, value) => sum + value, 0) / numericScores.length : null;
      return {
        assessmentId: assessment.id,
        name: assessment.name,
        date: assessment.date,
        maxScore: assessment.maxScore,
        average,
        min: numericScores.length > 0 ? Math.min(...numericScores) : null,
        max: numericScores.length > 0 ? Math.max(...numericScores) : null,
        count: numericScores.length,
        // A student counts as submitted once any of their marks is recorded, so a
        // student with several paper marks is not counted more than once.
        missing: Math.max(0, totalStudents - scoredStudents.size),
      };
    });
  }, [classes]);

  const getSubjectsWithMissingScoresForAudit = useCallback((classIndex: number, assessmentId: string) => {
    const selectedClass = classes[classIndex];
    if (!selectedClass || !assessmentId) return [];

    const assessment = (selectedClass.assessments ?? []).find((a) => a.id === assessmentId);
    if (!assessment) return [];

    const auditReports: SubjectAuditReport[] = [];

    selectedClass.streams.forEach((stream) => {
      stream.subjects.forEach((subject) => {
        const subjectName = typeof subject === 'string' ? subject : subject.name;
        const subjectScores = assessment.subjectScores?.[subjectName] ?? {};
        const paperScores = assessment.paperScores?.[subjectName] ?? {};

        // A-Level subjects are marked per paper, so a subject counts as scored
        // when either its subject map or any of its paper maps holds a mark.
        const hasAnyScores =
          Object.values(subjectScores).some((v) => typeof v === 'number') ||
          Object.values(paperScores).some((byStudent) =>
            Object.values(byStudent ?? {}).some((v) => typeof v === 'number')
          );

        if (!hasAnyScores && stream.students.length > 0) {
          const teacher = typeof subject === 'string' ? undefined : (subject.teacherId ? teachers.find((t) => t.id === subject.teacherId) : undefined);

          auditReports.push({
            className: selectedClass.name,
            classLevel: selectedClass.level,
            streamName: stream.name,
            subjectName,
            teacherId: typeof subject === 'string' ? undefined : subject.teacherId,
            teacherName: teacher?.name ?? 'Unassigned',
            totalStudents: stream.students.length,
            assessmentId,
            assessmentName: assessment.name,
            assessmentDate: assessment.date,
          });
        }
      });
    });

    return auditReports;
  }, [classes, teachers]);

  const exportAssessmentsCSV = useCallback((classIndex: number) => {
    const selectedClass = classes[classIndex];
    if (!selectedClass) return '';
    const students = selectedClass.streams.flatMap((stream) => stream.students);
    const rows = [[
      'className',
      'assessmentId',
      'assessmentName',
      'date',
      'maxScore',
      'studentID',
      'studentName',
      'studentInternalId',
      'score',
    ].join(',')];

    (selectedClass.assessments ?? []).forEach((assessment) => {
      students.forEach((student) => {
        rows.push([
          escapeCsvValue(selectedClass.name),
          escapeCsvValue(assessment.id),
          escapeCsvValue(assessment.name),
          escapeCsvValue(assessment.date ?? ''),
          escapeCsvValue(assessment.maxScore ?? ''),
          escapeCsvValue(student.studentID),
          escapeCsvValue(`${student.firstName} ${student.secondName}`.trim()),
          escapeCsvValue(student.id),
          escapeCsvValue(assessment.scores?.[student.id] ?? ''),
        ].join(','));
      });
    });

    return rows.join('\n');
  }, [classes]);

  const importAssessmentsFromCSV = useCallback((classIndex: number, csvText: string) => {
    const lines = csvText.split(/\r?\n/).filter((line) => line.trim().length > 0);
    if (lines.length <= 1) return { created: 0, updated: 0 };

    const headers = parseCsvLine(lines[0]).map((header) => header.trim());
    const rows = lines.slice(1).map((line) => {
      const values = parseCsvLine(line);
      return headers.reduce<Record<string, string>>((acc, header, index) => {
        acc[header] = values[index] ?? '';
        return acc;
      }, {});
    });

    let created = 0;
    let updated = 0;

    setClasses((prev) => prev.map((cls, index) => {
      if (index !== classIndex) return cls;
      const students = cls.streams.flatMap((stream) => stream.students);
      const assessments = [...(cls.assessments ?? [])];

      rows.forEach((row) => {
        const assessmentId = row.assessmentId?.trim();
        const assessmentName = row.assessmentName?.trim();
        if (!assessmentId && !assessmentName) return;

        let assessment = assessments.find((item) => item.id === assessmentId)
          ?? assessments.find((item) => item.name === assessmentName && (item.date ?? '') === (row.date ?? ''));

        if (!assessment) {
          const newAssessment = {
            id: assessmentId || makeId('asm'),
            name: assessmentName || 'Assessment',
            date: row.date || undefined,
            maxScore: row.maxScore ? Number(row.maxScore) : undefined,
            academicYearId: currentAcademicYearId,
            termId: currentTermId,
            scores: {},
            subjectScores: {},
          };
          assessments.push(newAssessment);
          assessment = newAssessment;
          created += 1;
        }

        if (!assessment) return;

        const student = students.find((item) => item.id === row.studentInternalId || item.studentID === row.studentID);
        if (!student) return;

        const scoreText = row.score?.trim() ?? '';
        assessment.scores[student.id] = scoreText === '' ? null : Number(scoreText);
        if (assessment.maxScore === undefined && row.maxScore) {
          assessment.maxScore = Number(row.maxScore);
        }
        if (!assessment.date && row.date) {
          assessment.date = row.date;
        }
        updated += 1;
      });

      return { ...cls, assessments };
    }));

    return { created, updated };
  }, [setClasses, currentAcademicYearId, currentTermId]);

  const value = useMemo(() => ({
    classes,
    setClasses,
    teachers,
    catalog,
    isHydrated,
    addTeacher,
    editTeacher,
    removeTeacher,
    setCategory,
    addSubjectToStream,
    addSubjectToAllStreams,
    removeSubjectFromStream,
    updateSubjectInStream,
    addStudentToStream,
    editStudentInStream,
    removeStudentFromStream,
    importStudentsToStream,
    setClassTeacher,
    addAssessmentToClass,
    removeAssessmentFromClass,
    setScoreForAssessment,
    setSubjectScoreForAssessment,
    setPaperScoreForAssessment,
    updateAssessmentInClass,
    getAssessmentReportsForClass,
    getSubjectsWithMissingScoresForAudit,
    exportAssessmentsCSV,
    importAssessmentsFromCSV,
    isSaving,
    syncError,
    saveWarning,
    hasUnsavedChanges,
    saveChanges,
    academicYears,
    currentAcademicYearId,
    currentTermId,
    setAcademicYears,
    setCurrentAcademicYearId,
    setCurrentTermId,
  }), [
    classes,
    setClasses,
    teachers,
    catalog,
    isHydrated,
    addTeacher,
    editTeacher,
    removeTeacher,
    setCategory,
    addSubjectToStream,
    addSubjectToAllStreams,
    removeSubjectFromStream,
    updateSubjectInStream,
    addStudentToStream,
    editStudentInStream,
    removeStudentFromStream,
    importStudentsToStream,
    setClassTeacher,
    addAssessmentToClass,
    removeAssessmentFromClass,
    setScoreForAssessment,
    setSubjectScoreForAssessment,
    setPaperScoreForAssessment,
    updateAssessmentInClass,
    getAssessmentReportsForClass,
    getSubjectsWithMissingScoresForAudit,
    exportAssessmentsCSV,
    importAssessmentsFromCSV,
    isSaving,
    syncError,
    saveWarning,
    hasUnsavedChanges,
    saveChanges,
    academicYears,
    currentAcademicYearId,
    currentTermId,
    setAcademicYears,
    setCurrentAcademicYearId,
    setCurrentTermId,
  ]);

  return (
    <SchoolDataContext.Provider value={value}>
      <SchoolScopeContext.Provider value={declareScope}>{children}</SchoolScopeContext.Provider>
    </SchoolDataContext.Provider>
  );
}

export function useSchoolData() {
  const ctx = useContext(SchoolDataContext);
  if (!ctx) throw new Error('useSchoolData must be used within a SchoolDataProvider');
  return ctx;
}

// A page asks to be read the school without its students, and names the one
// class it wants read back.
//
// It exists because the school is read as a whole and a page edits one class: a
// class is ~27 KB of students out of ~1.44 MB, so a page that only ever shows
// one of them pays for all 1800 otherwise. The provider answers with a read that
// has every class empty and marked `studentsLoaded: false`, and fetches the
// named class separately; see applyLoadedStudents() for how the two are put
// together and the delete guard in the server's write planner for why the mark
// matters.
//
// Pass null for either argument while the page does not know its class yet: a
// page that cannot name a class is read the whole school, which is what it would
// have got anyway.
export function useScopedStudents(level?: string | null, className?: string | null) {
  const declare = useContext(SchoolScopeContext);

  useEffect(() => {
    declare(level && className ? { level, name: className } : null);
    // Declared again on the way out. The provider outlives the page, so without
    // this the next page would inherit a school read without students and be
    // looking at classes it cannot see anybody in.
    return () => declare(null);
  }, [declare, level, className]);
}

export function useIsClassTeacher(classIndex: number, streamName?: string) {
  const { classes } = useSchoolData();
  const { currentUser, isTeacher } = useAuth();

  return useMemo(() => {
    if (!isTeacher || !currentUser || classIndex < 0) return false;
    const selectedClass = classes[classIndex];
    const selectedStream = selectedClass?.streams.find((stream) => stream.name === streamName);
    return selectedStream?.classTeacherId === currentUser.id;
  }, [classIndex, classes, currentUser, isTeacher, streamName]);
}
