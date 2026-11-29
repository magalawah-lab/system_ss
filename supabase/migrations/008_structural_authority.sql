-- ============================================================================
-- 008_structural_authority.sql
--
-- RELEASE 3. Makes the relational tables the source of truth for STRUCTURE, so
-- a structural save stops being "read the whole ~900 KB blob, edit it, write the
-- whole row back under one global revision".
--
-- WHAT THIS FIXES
--   Release 2 did this for marks: a mark is one row in public.scores, so two
--   teachers entering marks touch different rows and neither loses their save.
--   Structure was left on the blob, so it still had the two problems Release 2
--   removed from marks:
--     * one global `revision` on the single school_state row meant any two
--       structural edits anywhere in the school collided; the loser was refused
--       and had to reload and retype their work. There was no merge path.
--     * every structural write read and rewrote ~900 KB, and the classes array
--       written back still carried a lagging copy of every mark.
--
--   After this file + the Release 3 code, a class, stream, subject, student or
--   assessment is one row:
--     * two people editing different entities both save (a row-level check
--       refuses only an entity that changed since the saving tab loaded, and
--       names it instead of failing the whole save),
--     * a structural save writes only the entities that actually differ,
--     * the blob no longer holds the classes array at all, so there is exactly
--       one copy of the structure and one copy of the marks.
--
-- WHAT IT ADDS
--   * position / structure_revision / updated_at on the five structural tables,
--     so a read can return the school in the order it was in (position) and a
--     write can tell "you edited this from a copy older than the row" apart
--     from "you edited something nobody else touched" (structure_revision).
--   * public.structure_state, a one-row monotonic counter that replaces the
--     blob's `revision` as the number the browser names as its base.
--   * public.apply_structure_rows(), the one write path: six lists of rows and
--     six lists of ids, applied in one transaction with a per-row revision
--     check, plus public.structure_snapshot() for the read side (one round trip
--     returning the whole structure as one jsonb value - PostgREST caps a table
--     read at db-max-rows, so six `select *` calls would silently truncate).
--   * Unique indexes on the keys the write path matches on, so a match is a
--     fact rather than a hope, and a double insert fails loudly instead of
--     creating a duplicate student.
--   * public.school_revisions(), which returns the two counters and nothing
--     else, so a browser can ask "has anything changed?" for ~120 bytes instead
--     of paying ~1.4 MB to be told nothing did. It is what makes the read
--     on-change instead of on-a-timer.
--   * STEP 1b's columns: the four values the seeded relational schema cannot
--     hold but the browser contract needs (teacher links as text, per-stream
--     subject initials and category, and the academic year / term as the browser
--     wrote them), filled by STEP 5b. Without them, switching the read path onto
--     the rows would silently drop class teachers and empty every marksheet
--     filter. STEP 3b carries a subject rename across into public.scores, which
--     is the one place the name-keyed mark rows have to follow a structural edit.
--
-- SAFETY / ROLLBACK
--   * Additive until STEP 6. Steps 1-4 add columns, indexes, a table and two
--     functions; they do not change a single existing value (positions and
--     revisions are stamped by STEP 5, which is also additive).
--   * STEP 5b writes only the columns STEP 1b just added, so it changes no value
--     the previous code reads. Rollback is still "put the blob back".
--   * STEP 5 copies the whole school_state row to public.school_state_archive_008
--     BEFORE anything is emptied, and this file does not empty it: STEP 6 is
--     commented out on purpose and is run by hand after the code is deployed and
--     verified. Until then the blob still holds the old classes array and the
--     previous code still works, so the rollback is "deploy the previous commit".
--   * Full rollback after STEP 6:
--        update public.school_state
--           set classes = (select classes from public.school_state_archive_008
--                           where id = 'default')
--         where id = 'default';
--     then deploy the previous commit. The archive table is the copy.
--   * STEP 7 drops the Release 2 sync wrapper that read that array, so run it
--     last and only once Release 3 is settled: rolling back past it means
--     recreating public.sync_relational_structure() from 003 as well as
--     restoring the blob above.
--   * Nothing here writes public.scores except STEP 4's check, which reads.
--
-- ORDER TO RUN IT IN
--   0. Take a fresh backup: GET <app-url>/api/backup
--   1. Run 007_recover_blob_base_marks.sql. It is insert-only and re-runnable;
--      it turns every blob mark that a student row can still resolve into a row
--      of public.scores, so no recoverable mark is left behind when the blob
--      classes array is emptied in STEP 6. (Already applied on 2026-11-27, so on
--      the live project this is a no-op that prints missing_before = 0.)
--   2. Run ALL of this file EXCEPT STEPs 6 and 7. Read STEP 5's report: `deltas`
--      must be all zero except `blob_marks_unmapped`, which is the known dead set
--      (101 keys on the live project, naming students the blob itself no longer
--      contains - see 007's header).
--   3. Deploy the Release 3 code.
--   4. Verify in the app: class list, a student list, a marksheet with existing
--      marks, and one edit of each kind (add/move/remove a student, add an
--      assessment, enter a mark). Then reload every open tab - a tab opened
--      before this file was run holds the old blob revision and cannot save
--      until it reloads (by design: that is what stops it overwriting).
--   5. Only then run STEP 6, and re-check it with the SELECT at the end. Then
--      STEP 7, once nothing has needed a rollback.
-- ============================================================================


-- ---------------------------------------------------------------------------
-- STEP 1: the columns the write path needs.
--
-- structure_revision is stamped on the row every time it changes, and holds the
-- value of public.structure_state at that moment. A saving tab names the
-- revision it loaded as its base; a row whose stamp is above that base has been
-- changed since, so the write is refused for that row only. Everything else in
-- the same save still lands.
--
-- position exists because the client model has no ids for classes, streams or
-- subjects - it identifies them by name - and its arrays are shown in the order
-- they arrive. Without a stored order the school would come back alphabetised.
-- ---------------------------------------------------------------------------
alter table public.classes         add column if not exists position integer not null default 0;
alter table public.classes         add column if not exists structure_revision bigint not null default 0;
alter table public.classes         add column if not exists updated_at timestamptz not null default now();

alter table public.streams         add column if not exists position integer not null default 0;
alter table public.streams         add column if not exists structure_revision bigint not null default 0;
alter table public.streams         add column if not exists updated_at timestamptz not null default now();

alter table public.subjects        add column if not exists position integer not null default 0;
alter table public.subjects        add column if not exists structure_revision bigint not null default 0;
alter table public.subjects        add column if not exists updated_at timestamptz not null default now();

alter table public.stream_subjects add column if not exists position integer not null default 0;
alter table public.stream_subjects add column if not exists structure_revision bigint not null default 0;
alter table public.stream_subjects add column if not exists updated_at timestamptz not null default now();

alter table public.students        add column if not exists position integer not null default 0;
alter table public.students        add column if not exists structure_revision bigint not null default 0;
alter table public.students        add column if not exists updated_at timestamptz not null default now();

alter table public.assessments     add column if not exists position integer not null default 0;
alter table public.assessments     add column if not exists structure_revision bigint not null default 0;
alter table public.assessments     add column if not exists updated_at timestamptz not null default now();

-- ---------------------------------------------------------------------------
-- STEP 1b: the values the relational schema as seeded CANNOT hold, and which the
-- browser contract still uses. Without these, making the rows authoritative would
-- silently drop data the app already shows.
--
-- teachers
--   The client stores a teacher link as a short random string
--   (app/api/teachers/route.ts: crypto.randomUUID().slice(0, 9)) - not a UUID -
--   while streams.class_teacher_id / stream_subjects.teacher_id are UUID columns
--   pointing at public.teachers, which is Auth-backed and which the application
--   never writes. 003 therefore drops every teacher link it cannot resolve, and
--   its report counts them in `teacher_links_dropped`. So the link is kept here
--   as text, on the stream and the stream-subject, exactly as the client sends it.
--
-- category / initials
--   The blob holds these per stream-subject. `subjects` only has one row per
--   (level, name), so two streams that name the same subject would collapse onto
--   one category. Keeping them on stream_subjects preserves what the client sent.
--
-- academic year / term
--   The client uses non-UUID ids ("year-...") for years and terms. Both a text
--   `blob_id` on academic_years/terms (so a row can be resolved back to the id the
--   browser knows) and a text ref on the assessment are stored: the ref is what
--   the browser gets back verbatim, the blob_id is what makes the year/term
--   filter and the marksheet grouping resolve to a row.
-- ---------------------------------------------------------------------------
alter table public.streams         add column if not exists teacher_ref text;
alter table public.stream_subjects add column if not exists teacher_ref text;
alter table public.stream_subjects add column if not exists initials text;
alter table public.stream_subjects add column if not exists category text;
alter table public.assessments     add column if not exists academic_year_ref text;
alter table public.assessments     add column if not exists term_ref text;
alter table public.academic_years  add column if not exists blob_id text;
alter table public.terms           add column if not exists blob_id text;

-- ---------------------------------------------------------------------------
-- STEP 2: the keys the write path matches on.
--
-- A partial unique index on blob_id where it is not null: rows without a
-- blob_id (none, after 003's mapping, but the column is nullable) are left
-- alone, and the app's write path refuses to touch them at all.
--
-- These are not decoration. The diff matches a student by blob_id and an
-- assessment by blob_id, and inserts on (class, level) / (stream, subject). If
-- two rows could carry the same key, a save would pick one arbitrarily and add
-- to it; with the index the second insert fails and the save reports it.
-- ---------------------------------------------------------------------------
create unique index if not exists students_blob_id_key    on public.students (blob_id)    where blob_id is not null;
create unique index if not exists assessments_blob_id_key on public.assessments (blob_id) where blob_id is not null;
create unique index if not exists classes_name_level_key  on public.classes (name, level);
create unique index if not exists streams_class_name_key  on public.streams (class_id, name);
create unique index if not exists subjects_level_name_key on public.subjects (level, name);
create unique index if not exists stream_subjects_pair_key on public.stream_subjects (stream_id, subject_id);
create unique index if not exists academic_years_blob_id_key on public.academic_years (blob_id) where blob_id is not null;
create unique index if not exists terms_blob_id_key          on public.terms (blob_id)          where blob_id is not null;

-- ---------------------------------------------------------------------------
-- STEP 3: the revision counter.
--
-- One row, one number, bumped once per structural save. It replaces the blob's
-- `revision` as the value GET /api/classes hands the browser and POST
-- /api/classes expects back. It is deliberately NOT the blob's revision: the
-- blob no longer carries structure, and a number that moved when a teacher was
-- renamed would refuse structural saves for no reason.
-- ---------------------------------------------------------------------------
create table if not exists public.structure_state (
  id text primary key,
  revision bigint not null default 0,
  updated_at timestamptz not null default now()
);

insert into public.structure_state (id, revision, updated_at)
values ('default', 0, now())
on conflict (id) do nothing;

-- Single statement, so two concurrent saves cannot read the same number and
-- then both write `n + 1`: the UPDATE takes the row lock and the loser waits.
create or replace function public.next_structure_revision()
returns bigint
language plpgsql
as $$
declare
  v_revision bigint;
begin
  update public.structure_state
     set revision = revision + 1,
         updated_at = now()
   where id = 'default'
  returning revision into v_revision;

  if v_revision is null then
    insert into public.structure_state (id, revision, updated_at)
    values ('default', 1, now())
    on conflict (id) do update
      set revision = public.structure_state.revision + 1,
          updated_at = now()
    returning revision into v_revision;
  end if;

  return v_revision;
end;
$$;

-- ---------------------------------------------------------------------------
-- STEP 3b: carry a subject rename across into the marks.
--
-- The browser identifies a subject by name, and renaming one is a normal edit
-- (app/context/SchoolDataContext.tsx, updateSubjectInStream: it renames the key
-- in every assessment's subjectScores / paperScores as well). Marks live one row
-- per mark in public.scores and are keyed by that name, so a rename that stopped
-- at the structure tables would leave every existing mark under the old name and
-- the new name's marksheet would come back empty.
--
-- Scoped to one level, because a subject row is (level, name): renaming "Physics"
-- in an A-Level stream is a rename of the A-Level Physics, and an O-Level
-- Physics must keep its marks. The caller only calls this once the old subject
-- has no stream_subject left pointing at it, so a name still in use is never
-- rewritten.
-- ---------------------------------------------------------------------------
create or replace function public.rename_subject_scores(p_level text, p_old text, p_new text)
returns integer
language plpgsql
as $$
declare
  v_count integer := 0;
begin
  if coalesce(p_old, '') = '' or coalesce(p_new, '') = '' or p_old = p_new then
    return 0;
  end if;

  -- 005 derives scores.id from assessment:student:subject:paper, so a row that
  -- already carries the target key would collide with the next mark write for
  -- the new name. Drop those instead of renaming into them; the newer value wins.
  delete from public.scores s
   using public.assessments a, public.classes c
   where a.id = s.assessment_id
     and c.id = a.class_id
     and coalesce(c.level, '') = coalesce(p_level, '')
     and s.subject_name = p_old
     and exists (
       select 1
         from public.scores t
        where t.assessment_id = s.assessment_id
          and t.student_id = s.student_id
          and t.subject_name = p_new
          and coalesce(t.paper_name, '') = coalesce(s.paper_name, '')
     );

  update public.scores s
     set subject_name = p_new
    from public.assessments a, public.classes c
   where a.id = s.assessment_id
     and c.id = a.class_id
     and coalesce(c.level, '') = coalesce(p_level, '')
     and s.subject_name = p_old;
  get diagnostics v_count = row_count;

  return v_count;
end;
$$;

-- ---------------------------------------------------------------------------
-- STEP 3c: apply one structural save.
--
-- This is the whole write path. The server works out what changed (it has the
-- browser's array and the rows), then hands the result here as six lists of rows
-- to write and six lists of ids to remove. Everything below happens in ONE
-- transaction, so a structural save cannot half-land, and one statement per
-- table means a save that touches 300 assessments is still a handful of round
-- trips rather than 300.
--
-- The per-row check is the `where` on DO UPDATE: a row whose structure_revision
-- is above the revision the saving tab loaded was changed by someone else since,
-- so that row is left alone and its id simply does not come back in `applied`.
-- The caller turns those into "someone else changed this" and everything else in
-- the same save still lands. That is the whole point of the exercise: the old
-- blob had one revision for the entire school, so one collision refused the
-- whole save.
--
-- p_force (restore-from-backup, /api/init) skips the check.
--
-- Ids for classes, streams, subjects and stream_subjects are derived by the
-- caller with the same stableId()/blob_stable_id() formula the seed used, so two
-- tabs that create the same new class at the same moment produce the same id and
-- collide on the primary key - where DO UPDATE resolves it - rather than on the
-- (name, level) index, where the save would just fail.
-- ---------------------------------------------------------------------------
create or replace function public.apply_structure_rows(
  p_rows jsonb,
  p_deletes jsonb,
  p_base_revision bigint,
  p_force boolean default false
)
returns jsonb
language plpgsql
set search_path = public
as $fn$
declare
  v_revision bigint;
  v_guard bigint := coalesce(p_base_revision, 0);
  v_force boolean := coalesce(p_force, false);
  a_classes uuid[];        a_streams uuid[];        a_subjects uuid[];
  a_stream_subjects uuid[]; a_students uuid[];       a_assessments uuid[];
  d_classes uuid[];        d_streams uuid[];        d_subjects uuid[];
  d_stream_subjects uuid[]; d_students uuid[];       d_assessments uuid[];
  v_classes uuid[];        v_streams uuid[];        v_subjects uuid[];
  v_stream_subjects uuid[]; v_students uuid[];       v_assessments uuid[];
begin
  -- Bumped first: the rows written below are stamped with the number a browser
  -- will name as its next base. An unused number is harmless (the counter is only
  -- ever compared against a row's stamp, and never for gaps).
  v_revision := public.next_structure_revision();

  -- ====================================================== upserts, parents first
  with input as (
    select * from jsonb_populate_recordset(null::public.classes, public.blob_array(p_rows->'classes'))
  ), applied as (
    insert into public.classes (id, name, level, position, structure_revision, updated_at)
    select id, name, level, position, v_revision, now() from input
    on conflict (id) do update
       set name = excluded.name,
           level = excluded.level,
           position = excluded.position,
           structure_revision = v_revision,
           updated_at = now()
     where v_force or public.classes.structure_revision <= v_guard
    returning id
  )
  select coalesce(array_agg(id), array[]::uuid[]) into a_classes from applied;

  with input as (
    select * from jsonb_populate_recordset(null::public.streams, public.blob_array(p_rows->'streams'))
  ), applied as (
    insert into public.streams (id, class_id, name, teacher_ref, position, structure_revision, updated_at)
    select id, class_id, name, teacher_ref, position, v_revision, now() from input
    on conflict (id) do update
       set class_id = excluded.class_id,
           name = excluded.name,
           teacher_ref = excluded.teacher_ref,
           position = excluded.position,
           structure_revision = v_revision,
           updated_at = now()
     where v_force or public.streams.structure_revision <= v_guard
    returning id
  )
  select coalesce(array_agg(id), array[]::uuid[]) into a_streams from applied;

  with input as (
    select * from jsonb_populate_recordset(null::public.subjects, public.blob_array(p_rows->'subjects'))
  ), applied as (
    insert into public.subjects (id, name, level, category, position, structure_revision, updated_at)
    select id, name, level, category, position, v_revision, now() from input
    on conflict (id) do update
       set name = excluded.name,
           level = excluded.level,
           category = excluded.category,
           position = excluded.position,
           structure_revision = v_revision,
           updated_at = now()
     where v_force or public.subjects.structure_revision <= v_guard
    returning id
  )
  select coalesce(array_agg(id), array[]::uuid[]) into a_subjects from applied;

  with input as (
    select * from jsonb_populate_recordset(null::public.stream_subjects, public.blob_array(p_rows->'stream_subjects'))
  ), applied as (
    insert into public.stream_subjects (id, stream_id, subject_id, teacher_ref, initials, category, papers, position, structure_revision, updated_at)
    select id, stream_id, subject_id, teacher_ref, initials, category, papers, position, v_revision, now() from input
    on conflict (id) do update
       set stream_id = excluded.stream_id,
           subject_id = excluded.subject_id,
           teacher_ref = excluded.teacher_ref,
           initials = excluded.initials,
           category = excluded.category,
           papers = excluded.papers,
           position = excluded.position,
           structure_revision = v_revision,
           updated_at = now()
     where v_force or public.stream_subjects.structure_revision <= v_guard
    returning id
  )
  select coalesce(array_agg(id), array[]::uuid[]) into a_stream_subjects from applied;

  with input as (
    select * from jsonb_populate_recordset(null::public.students, public.blob_array(p_rows->'students'))
  ), applied as (
    insert into public.students (id, stream_id, student_id, first_name, second_name, other_names, gender,
                                 subjects, optional_subjects, blob_id, position, structure_revision, updated_at)
    select id, stream_id, student_id, first_name, second_name, other_names, gender,
           subjects, optional_subjects, blob_id, position, v_revision, now() from input
    on conflict (id) do update
       set stream_id = excluded.stream_id,
           student_id = excluded.student_id,
           first_name = excluded.first_name,
           second_name = excluded.second_name,
           other_names = excluded.other_names,
           gender = excluded.gender,
           subjects = excluded.subjects,
           optional_subjects = excluded.optional_subjects,
           blob_id = excluded.blob_id,
           position = excluded.position,
           structure_revision = v_revision,
           updated_at = now()
     where v_force or public.students.structure_revision <= v_guard
    returning id
  )
  select coalesce(array_agg(id), array[]::uuid[]) into a_students from applied;

  with input as (
    select * from jsonb_populate_recordset(null::public.assessments, public.blob_array(p_rows->'assessments'))
  ), applied as (
    insert into public.assessments (id, class_id, name, date, max_score, academic_year_id, term_id,
                                    academic_year_ref, term_ref, blob_id, position, structure_revision, updated_at)
    select id, class_id, name, date, max_score, academic_year_id, term_id,
           academic_year_ref, term_ref, blob_id, position, v_revision, now() from input
    on conflict (id) do update
       set class_id = excluded.class_id,
           name = excluded.name,
           date = excluded.date,
           max_score = excluded.max_score,
           academic_year_id = excluded.academic_year_id,
           term_id = excluded.term_id,
           academic_year_ref = excluded.academic_year_ref,
           term_ref = excluded.term_ref,
           blob_id = excluded.blob_id,
           position = excluded.position,
           structure_revision = v_revision,
           updated_at = now()
     where v_force or public.assessments.structure_revision <= v_guard
    returning id
  )
  select coalesce(array_agg(id), array[]::uuid[]) into a_assessments from applied;

  -- ===================================================== deletes, children first
  -- The marks of a deleted assessment or student go with it, the way 003's seed
  -- removes them. Leaving them would keep a score row pointing at a row that no
  -- longer exists, and the read path would resurrect it under the old id.
  select coalesce(array_agg(value::uuid), array[]::uuid[]) into v_assessments
    from jsonb_array_elements_text(public.blob_array(p_deletes->'assessments')) t(value);
  select coalesce(array_agg(value::uuid), array[]::uuid[]) into v_students
    from jsonb_array_elements_text(public.blob_array(p_deletes->'students')) t(value);
  select coalesce(array_agg(value::uuid), array[]::uuid[]) into v_stream_subjects
    from jsonb_array_elements_text(public.blob_array(p_deletes->'stream_subjects')) t(value);
  select coalesce(array_agg(value::uuid), array[]::uuid[]) into v_streams
    from jsonb_array_elements_text(public.blob_array(p_deletes->'streams')) t(value);
  select coalesce(array_agg(value::uuid), array[]::uuid[]) into v_subjects
    from jsonb_array_elements_text(public.blob_array(p_deletes->'subjects')) t(value);
  select coalesce(array_agg(value::uuid), array[]::uuid[]) into v_classes
    from jsonb_array_elements_text(public.blob_array(p_deletes->'classes')) t(value);

  if array_length(v_assessments, 1) is not null then
    delete from public.scores where assessment_id = any(v_assessments);
  end if;
  if array_length(v_students, 1) is not null then
    delete from public.scores where student_id = any(v_students);
  end if;

  with gone as (
    delete from public.assessments
     where id = any(v_assessments)
       and (v_force or structure_revision <= v_guard)
    returning id
  )
  select coalesce(array_agg(id), array[]::uuid[]) into d_assessments from gone;

  with gone as (
    delete from public.students
     where id = any(v_students)
       and (v_force or structure_revision <= v_guard)
    returning id
  )
  select coalesce(array_agg(id), array[]::uuid[]) into d_students from gone;

  with gone as (
    delete from public.stream_subjects
     where id = any(v_stream_subjects)
       and (v_force or structure_revision <= v_guard)
    returning id
  )
  select coalesce(array_agg(id), array[]::uuid[]) into d_stream_subjects from gone;

  with gone as (
    delete from public.streams
     where id = any(v_streams)
       and (v_force or structure_revision <= v_guard)
    returning id
  )
  select coalesce(array_agg(id), array[]::uuid[]) into d_streams from gone;

  with gone as (
    delete from public.subjects
     where id = any(v_subjects)
       and (v_force or structure_revision <= v_guard)
    returning id
  )
  select coalesce(array_agg(id), array[]::uuid[]) into d_subjects from gone;

  with gone as (
    delete from public.classes
     where id = any(v_classes)
       and (v_force or structure_revision <= v_guard)
    returning id
  )
  select coalesce(array_agg(id), array[]::uuid[]) into d_classes from gone;

  return jsonb_build_object(
    'revision', v_revision,
    'applied', jsonb_build_object(
      'classes',         to_jsonb(a_classes),
      'streams',         to_jsonb(a_streams),
      'subjects',        to_jsonb(a_subjects),
      'stream_subjects', to_jsonb(a_stream_subjects),
      'students',        to_jsonb(a_students),
      'assessments',     to_jsonb(a_assessments)
    ),
    'deleted', jsonb_build_object(
      'classes',         to_jsonb(d_classes),
      'streams',         to_jsonb(d_streams),
      'subjects',        to_jsonb(d_subjects),
      'stream_subjects', to_jsonb(d_stream_subjects),
      'students',        to_jsonb(d_students),
      'assessments',     to_jsonb(d_assessments)
    )
  );
end;
$fn$;

-- ---------------------------------------------------------------------------
-- STEP 3d: read the whole structure in one round trip.
--
-- Same reason 006 reads the marks through a function: PostgREST caps a table
-- read at db-max-rows (1000 by default) and returns the short answer without
-- saying so. public.students is past that on a real school, so six
-- `select * from <table>` calls would quietly hand the browser a fraction of
-- the school - missing students are not a slow page, they are a wrong one.
-- One function returning one jsonb value has no such limit, and it replaces
-- six round trips with one.
--
-- `position` leads every ordering, with the natural key as the tie-break, so
-- what the browser gets back is the order the arrays were last saved in. The
-- ordering is per parent (a stream's students in position order, then the next
-- stream), which is what lets the caller group by parent and keep the order.
-- `subjects` is a (level, name) dictionary and is not ordered by position on
-- the way out: the order a stream's subjects appear in is
-- stream_subjects.position.
-- ---------------------------------------------------------------------------
create or replace function public.structure_snapshot()
returns jsonb
language sql
stable
set search_path = public
as $fn$
  select jsonb_build_object(
    'revision', coalesce((select revision from public.structure_state where id = 'default'), 0),
    'classes', coalesce((
      select jsonb_agg(to_jsonb(t) order by t.position, t.name, t.level)
        from (select id, name, level, position from public.classes) t
    ), '[]'::jsonb),
    'streams', coalesce((
      select jsonb_agg(to_jsonb(t) order by t.class_id, t.position, t.name)
        from (select id, class_id, name, teacher_ref, position from public.streams) t
    ), '[]'::jsonb),
    'subjects', coalesce((
      select jsonb_agg(to_jsonb(t) order by t.position, t.level, t.name)
        from (select id, name, level, category, position from public.subjects) t
    ), '[]'::jsonb),
    'stream_subjects', coalesce((
      select jsonb_agg(to_jsonb(t) order by t.stream_id, t.position, t.subject_id)
        from (select id, stream_id, subject_id, teacher_ref, initials, category, papers, position
                from public.stream_subjects) t
    ), '[]'::jsonb),
    'students', coalesce((
      select jsonb_agg(to_jsonb(t) order by t.stream_id, t.position, t.student_id)
        from (select id, stream_id, student_id, first_name, second_name, other_names, gender,
                     subjects, optional_subjects, blob_id, position
                from public.students) t
    ), '[]'::jsonb),
    'assessments', coalesce((
      select jsonb_agg(to_jsonb(t) order by t.class_id, t.position, t.name)
        from (select id, class_id, name, date, max_score, academic_year_id, term_id,
                     academic_year_ref, term_ref, blob_id, position
                from public.assessments) t
    ), '[]'::jsonb)
  );
$fn$;

-- ---------------------------------------------------------------------------
-- STEP 3e: the two counters, and nothing else.
--
-- This exists so a browser can ask "has anything changed?" without paying for
-- the answer. structure_snapshot() plus assessment_scores_overlay() is about
-- 1.4 MB today, and a tab that polls them every five minutes spends ~17 MB an
-- hour to be told nothing changed. This is ~120 bytes and two primary-key
-- lookups, so the poll can stay frequent and still cost nothing, and the big
-- read only happens when a counter actually moves.
--
-- Both counters are returned together because they move independently: a
-- structural save moves structure_state, while a teacher or catalog save moves
-- school_state.revision. Reporting one and letting the client assume the other
-- would leave teacher edits invisible to a tab that never re-reads.
--
-- `structure` is null when the counter row is missing (this file not run yet),
-- which the client must read as "unknown", not as "revision zero".
-- ---------------------------------------------------------------------------
create or replace function public.school_revisions()
returns jsonb
language sql
stable
as $fn$
  select jsonb_build_object(
    'structure', (select revision from public.structure_state where id = 'default'),
    'blob',      (select revision from public.school_state    where id = 'default')
  );
$fn$;

-- ---------------------------------------------------------------------------
-- STEP 3f: the students of one class, for a page that only needs that class.
--
-- The students block is ~0.80 MB of the ~0.96 MB structure, and it is 83% of
-- what a tab downloads before it can draw anything: every teacher is sent all
-- 1,800 students on every load, including the ones working in a single stream.
-- A page that names the class it is working in can be sent that class instead -
-- ~27 KB - and this is the read that does it.
--
-- The shape is the one STEP 3d returns, keyed by stream name, so the caller
-- drops the result into the structure it already holds. The students are not
-- copies conjured up for this function: same columns, same order, so what a
-- scoped page sees is what a full read would have given it.
--
-- Keyed by (level, name) rather than by id because the browser has no class id:
-- classes, streams and subjects are identified by name in its contract, and a
-- class name is only unique within a level, which is why the level is part of
-- the key. `p_stream` narrows it to one stream; null means the whole class.
-- ---------------------------------------------------------------------------
create or replace function public.class_students(
  p_level  text,
  p_class  text,
  p_stream text default null
)
returns jsonb
language sql
stable
set search_path = public
as $fn$
  select coalesce(jsonb_object_agg(x.stream_name, x.students), '{}'::jsonb)
  from (
    select st.name as stream_name,
           coalesce(
             jsonb_agg(to_jsonb(s) order by s.position, s.student_id)
               filter (where s.id is not null),
             '[]'::jsonb
           ) as students
    from public.streams st
    join public.classes c on c.id = st.class_id
    left join (
      select id, stream_id, student_id, first_name, second_name, other_names, gender,
             subjects, optional_subjects, blob_id, position
      from public.students
    ) s on s.stream_id = st.id
    where c.level = p_level
      and c.name  = p_class
      and (p_stream is null or st.name = p_stream)
    group by st.id, st.name
  ) x;
$fn$;

-- ---------------------------------------------------------------------------
-- STEP 3g: find a student by name or admission number, without sending the
-- school to do it.
--
-- The header search used to run over the whole students array in the browser,
-- which only worked because every tab held all 1,800 of them. Once a page can
-- ask for a class instead, the search has nothing to search, so it moves here:
-- ten matches and the class they are in, instead of 0.80 MB to find them in.
--
-- The result carries the class name and the admission number because that is
-- what the search result navigates by - it opens student management on that
-- student. `ilike` over a 1,800 row table is a scan, and the cheapest one in
-- the database; it is not worth an index that would have to be maintained on
-- every student write.
-- ---------------------------------------------------------------------------
create or replace function public.search_students(p_query text, p_limit integer default 10)
returns jsonb
language sql
stable
set search_path = public
as $fn$
  select coalesce(jsonb_agg(to_jsonb(m)), '[]'::jsonb)
  from (
    select s.student_id          as "studentID",
           s.first_name           as "firstName",
           s.second_name          as "secondName",
           c.name                 as "className",
           c.level                as "level",
           st.name                as "streamName"
    from public.students s
    join public.streams st on st.id = s.stream_id
    join public.classes c on c.id  = st.class_id
    where coalesce(p_query, '') <> ''
      and (s.first_name ilike '%' || p_query || '%'
        or s.second_name ilike '%' || p_query || '%'
        or s.student_id  ilike '%' || p_query || '%')
    order by s.first_name, s.second_name, s.student_id
    limit greatest(coalesce(p_limit, 10), 1)
  ) m;
$fn$;

-- Server-side only, exactly as 005/006 lock down theirs. The application reaches
-- all seven functions through the service-role key, which keeps its own grant.
revoke execute on function public.structure_snapshot()                            from public, anon, authenticated;
revoke execute on function public.next_structure_revision()                       from public, anon, authenticated;
revoke execute on function public.apply_structure_rows(jsonb, jsonb, bigint, boolean) from public, anon, authenticated;
revoke execute on function public.rename_subject_scores(text, text, text)         from public, anon, authenticated;
revoke execute on function public.school_revisions()                              from public, anon, authenticated;
revoke execute on function public.class_students(text, text, text)                from public, anon, authenticated;
revoke execute on function public.search_students(text, integer)                  from public, anon, authenticated;

grant execute on function public.structure_snapshot()                            to service_role;
grant execute on function public.next_structure_revision()                       to service_role;
grant execute on function public.apply_structure_rows(jsonb, jsonb, bigint, boolean) to service_role;
grant execute on function public.rename_subject_scores(text, text, text)         to service_role;
grant execute on function public.school_revisions()                              to service_role;
grant execute on function public.class_students(text, text, text)                to service_role;
grant execute on function public.search_students(text, integer)                  to service_role;

-- ---------------------------------------------------------------------------
-- STEP 4: stamp the rows that already exist, and set the counter above the
-- blob revision they were seeded from.
--
-- Both halves matter.
--   * Every existing row is stamped with the same number, so nothing already
--     stored looks "changed since you loaded" to a tab that has just loaded.
--   * That number is set ABOVE the blob's last revision, so a tab opened before
--     this file ran - which is holding the blob's revision as its base - cannot
--     save: every row's stamp is above its base, so every entity it offers
--     comes back as a conflict and it is told to reload. That is the point. Its
--     copy is the blob's, and the reload is what moves it onto the rows.
--
-- Idempotent: on a second run the counter is only raised, never lowered, and
-- rows already stamped keep their stamp.
-- ---------------------------------------------------------------------------
do $$
declare
  v_blob_revision bigint;
  v_start bigint;
begin
  select greatest(coalesce(max(revision), 0), 0) into v_blob_revision
    from public.school_state
   where id = 'default';

  v_start := greatest(v_blob_revision, 1) + 1;

  update public.structure_state
     set revision = greatest(revision, v_start),
         updated_at = now()
   where id = 'default';

  select revision into v_start from public.structure_state where id = 'default';

  update public.classes         set structure_revision = v_start where structure_revision = 0;
  update public.streams         set structure_revision = v_start where structure_revision = 0;
  update public.subjects        set structure_revision = v_start where structure_revision = 0;
  update public.stream_subjects set structure_revision = v_start where structure_revision = 0;
  update public.students        set structure_revision = v_start where structure_revision = 0;
  update public.assessments     set structure_revision = v_start where structure_revision = 0;

  raise notice 'structure revision starts at % (blob revision was %)', v_start, v_blob_revision;
end;
$$;

-- ---------------------------------------------------------------------------
-- STEP 5: stamp the display order from the blob, archive the blob, and report.
--
-- Order first, because this is the last moment the blob's arrays exist and the
-- order only exists there. Rows are matched by the same keys 003 used to create
-- them, so this cannot invent a row; an unmatched row simply keeps position 0
-- and is ordered after the matched ones by name.
--
-- Then the archive. public.school_state is NOT modified here.
-- ---------------------------------------------------------------------------
do $$
declare
  v_classes jsonb;
  v_class jsonb;
  v_stream jsonb;
  v_student jsonb;
  v_assessment jsonb;
  v_subject jsonb;
  v_class_id uuid;
  v_stream_id uuid;
  v_subject_id uuid;
  ci integer;
  si integer;
  ti integer;
  ai integer;
  xi integer;
  v_students_stamped bigint := 0;
  v_assessments_stamped bigint := 0;
begin
  select coalesce(classes, '[]'::jsonb) into v_classes
    from public.school_state where id = 'default';

  ci := 0;
  for v_class in select * from jsonb_array_elements(public.blob_array(v_classes)) loop
    select c.id into v_class_id
      from public.classes c
     where c.name = coalesce(v_class->>'name', '')
       and coalesce(c.level, '') = coalesce(v_class->>'level', '')
     limit 1;

    if v_class_id is null then
      ci := ci + 1;
      continue;
    end if;

    update public.classes set position = ci where id = v_class_id;

    si := 0;
    for v_stream in select * from jsonb_array_elements(public.blob_array(v_class->'streams')) loop
      select s.id into v_stream_id
        from public.streams s
       where s.class_id = v_class_id
         and s.name = coalesce(v_stream->>'name', '')
       limit 1;

      if v_stream_id is not null then
        update public.streams set position = si where id = v_stream_id;

        ti := 0;
        for v_student in select * from jsonb_array_elements(public.blob_array(v_stream->'students')) loop
          update public.students
             set position = ti
           where blob_id = v_student->>'id';
          if found then
            v_students_stamped := v_students_stamped + 1;
          end if;
          ti := ti + 1;
        end loop;

        xi := 0;
        for v_subject in select * from jsonb_array_elements(public.blob_array(v_stream->'subjects')) loop
          select sub.id into v_subject_id
            from public.subjects sub
           where sub.name = coalesce(v_subject->>'name', '')
             and coalesce(sub.level, '') = coalesce(v_class->>'level', '')
           limit 1;

          if v_subject_id is not null then
            update public.stream_subjects
               set position = xi
             where stream_id = v_stream_id and subject_id = v_subject_id;
          end if;
          xi := xi + 1;
        end loop;
      end if;

      si := si + 1;
    end loop;

    ai := 0;
    for v_assessment in select * from jsonb_array_elements(public.blob_array(v_class->'assessments')) loop
      update public.assessments
         set position = ai
       where blob_id = v_assessment->>'id'
         and class_id = v_class_id;
      if found then
        v_assessments_stamped := v_assessments_stamped + 1;
      end if;
      ai := ai + 1;
    end loop;

    ci := ci + 1;
  end loop;

  raise notice 'positions stamped from blob order: % students, % assessments',
    v_students_stamped, v_assessments_stamped;
end;
$$;

-- ---------------------------------------------------------------------------
-- STEP 5b: fill STEP 1b's columns from the blob, while the blob still has the
-- classes array. Same keys 003 used, so this cannot invent or merge a row.
--
-- The `raise notice` below is the count of rows this step changed, one per
-- column group. The after-the-fact version is `contract_columns_unfilled` in
-- the report: what is left null there is what the blob did not carry, and the
-- Release 3 read path degrades rather than silently drops those (a missing
-- stream teacher_ref reads as "no class teacher", a missing academic_year_ref
-- reads as an unfiltered marksheet).
-- ---------------------------------------------------------------------------
do $$
declare
  v_streams integer := 0;
  v_subjects integer := 0;
  v_years integer := 0;
  v_terms integer := 0;
  v_assessments integer := 0;
begin
  -- academic years and terms: match the blob's id to the row 003 created for it,
  -- which it matched by name (and by number for a term).
  with blob_years as (
    select ye.y->>'id' as blob_id, coalesce(ye.y->>'name', '') as name
      from public.school_state ss
      cross join lateral jsonb_array_elements(public.blob_array(ss.academic_years)) ye(y)
     where ss.id = 'default'
  ), picked as (
    select distinct on (b.name) b.name, b.blob_id
      from blob_years b
     where coalesce(b.blob_id, '') <> ''
     order by b.name, b.blob_id
  )
  update public.academic_years ay
     set blob_id = p.blob_id
    from picked p
   where ay.name = p.name
     and ay.blob_id is null;
  get diagnostics v_years = row_count;

  with blob_terms as (
    select ye.y->>'name' as year_name,
           te.t->>'id' as blob_id,
           greatest(1, least(3, coalesce((te.t->>'number')::integer, 1))) as term_number
      from public.school_state ss
      cross join lateral jsonb_array_elements(public.blob_array(ss.academic_years)) ye(y)
      cross join lateral jsonb_array_elements(public.blob_array(ye.y->'terms')) te(t)
     where ss.id = 'default'
  ), picked as (
    select distinct on (b.year_name, b.term_number) b.year_name, b.term_number, b.blob_id
      from blob_terms b
     where coalesce(b.blob_id, '') <> ''
     order by b.year_name, b.term_number, b.blob_id
  )
  update public.terms te
     set blob_id = p.blob_id
    from picked p
    join public.academic_years ay on ay.name = p.year_name
   where te.academic_year_id = ay.id
     and te.number = p.term_number
     and te.blob_id is null;
  get diagnostics v_terms = row_count;

  -- streams: the class-teacher link, as text.
  update public.streams s
     set teacher_ref = b.teacher_ref
    from (
      select cl.id as class_id,
             coalesce(se.s->>'name', 'A') as stream_name,
             nullif(coalesce(se.s->>'classTeacherId', ''), '') as teacher_ref
        from public.school_state ss
        cross join lateral jsonb_array_elements(public.blob_array(ss.classes)) ce(c)
        join public.classes cl
          on cl.name = coalesce(ce.c->>'name', '')
         and coalesce(cl.level, '') = case when ce.c->>'level' = 'A' then 'A' else 'O' end
        cross join lateral jsonb_array_elements(public.blob_array(ce.c->'streams')) se(s)
       where ss.id = 'default'
    ) b
   where s.class_id = b.class_id
     and s.name = b.stream_name
     and b.teacher_ref is not null
     and s.teacher_ref is null;
  get diagnostics v_streams = row_count;

  -- stream subjects: teacher link, initials and the per-stream category.
  update public.stream_subjects ss
     set teacher_ref = coalesce(ss.teacher_ref, b.teacher_ref),
         initials    = coalesce(ss.initials, b.initials),
         category    = coalesce(ss.category, b.category)
    from (
      select st.id as stream_id,
             sub.id as subject_id,
             nullif(coalesce(xe.x->>'teacherId', ''), '') as teacher_ref,
             nullif(coalesce(xe.x->>'initials', ''), '') as initials,
             nullif(coalesce(xe.x->>'category', ''), '') as category
        from public.school_state ss
        cross join lateral jsonb_array_elements(public.blob_array(ss.classes)) ce(c)
        join public.classes cl
          on cl.name = coalesce(ce.c->>'name', '')
         and coalesce(cl.level, '') = case when ce.c->>'level' = 'A' then 'A' else 'O' end
        cross join lateral jsonb_array_elements(public.blob_array(ce.c->'streams')) se(s)
        join public.streams st
          on st.class_id = cl.id
         and st.name = coalesce(se.s->>'name', 'A')
        cross join lateral jsonb_array_elements(public.blob_array(se.s->'subjects')) xe(x)
        join public.subjects sub
          on sub.name = coalesce(xe.x->>'name', coalesce(xe.x #>> '{}', ''))
         and coalesce(sub.level, '') = case when ce.c->>'level' = 'A' then 'A' else 'O' end
       where ss.id = 'default'
         and jsonb_typeof(xe.x) = 'object'
    ) b
   where ss.stream_id = b.stream_id
     and ss.subject_id = b.subject_id
     and (b.teacher_ref is not null or b.initials is not null or b.category is not null);
  get diagnostics v_subjects = row_count;

  -- assessments: the year and term ids exactly as the browser wrote them.
  update public.assessments a
     set academic_year_ref = coalesce(a.academic_year_ref, b.academic_year_ref),
         term_ref          = coalesce(a.term_ref, b.term_ref)
    from (
      select ae.a->>'id' as blob_id,
             nullif(coalesce(ae.a->>'academicYearId', ''), '') as academic_year_ref,
             nullif(coalesce(ae.a->>'termId', ''), '') as term_ref
        from public.school_state ss
        cross join lateral jsonb_array_elements(public.blob_array(ss.classes)) ce(c)
        cross join lateral jsonb_array_elements(public.blob_array(ce.c->'assessments')) ae(a)
       where ss.id = 'default'
    ) b
   where a.blob_id = b.blob_id
     and (b.academic_year_ref is not null or b.term_ref is not null);
  get diagnostics v_assessments = row_count;

  raise notice 'step 5b filled: % years, % terms, % streams, % stream_subjects, % assessments',
    v_years, v_terms, v_streams, v_subjects, v_assessments;
end;
$$;

-- The rollback copy. Made with `create table if not exists` + `insert` rather
-- than `create table as select`, so a second run does not overwrite the copy
-- that was taken before the first one.
create table if not exists public.school_state_archive_008 (
  id text primary key,
  classes jsonb,
  teachers jsonb,
  catalog jsonb,
  academic_years jsonb,
  revision bigint,
  updated_at timestamptz,
  archived_at timestamptz not null default now()
);

insert into public.school_state_archive_008 (id, classes, teachers, catalog, academic_years, revision, updated_at)
select ss.id, ss.classes, ss.teachers, ss.catalog, ss.academic_years, ss.revision, ss.updated_at
  from public.school_state ss
 where ss.id = 'default'
on conflict (id) do nothing;

-- The report. Read it as:
--   * `structure_revision` is the base every freshly loaded browser will name.
--   * `deltas` must be all zero except blob_marks_unmapped, which is the set of
--     blob mark keys whose student the blob itself no longer contains (101 on
--     the live project). Those are the only thing STEP 6 makes unreachable, and
--     they are already unreachable today - no read path can show a mark for a
--     student that does not exist, and 007 cannot insert them either.
--   * `blob_classes_archived` proves the rollback copy is in place before
--     anything is emptied.
select
  (select revision from public.structure_state where id = 'default') as structure_revision,
  jsonb_build_object(
    'classes',         (select count(*) from public.classes),
    'streams',         (select count(*) from public.streams),
    'subjects',        (select count(*) from public.subjects),
    'stream_subjects', (select count(*) from public.stream_subjects),
    'students',        (select count(*) from public.students),
    'students_with_blob_id', (select count(*) from public.students where blob_id is not null),
    'assessments',     (select count(*) from public.assessments),
    'assessments_with_blob_id', (select count(*) from public.assessments where blob_id is not null),
    'scores',          (select count(*) from public.scores)
  ) as table_counts,
  jsonb_build_object(
    'blob_classes',         jsonb_array_length(public.blob_array((select classes from public.school_state where id = 'default'))),
    'blob_marks_total',     public.blob_score_count((select classes from public.school_state where id = 'default')),
    'blob_marks_unmapped',  public.blob_score_count((select classes from public.school_state where id = 'default'))
                              - (select count(*) from public.scores)
  ) as blob_counts,
  jsonb_build_object(
    'blob_classes_archived', (select jsonb_array_length(public.blob_array(classes))
                                from public.school_state_archive_008 where id = 'default'),
    'structure_rows_stamped_0', jsonb_build_object(
      'classes',         (select count(*) from public.classes         where structure_revision = 0),
      'streams',         (select count(*) from public.streams         where structure_revision = 0),
      'subjects',        (select count(*) from public.subjects        where structure_revision = 0),
      'stream_subjects', (select count(*) from public.stream_subjects where structure_revision = 0),
      'students',        (select count(*) from public.students        where structure_revision = 0),
      'assessments',     (select count(*) from public.assessments     where structure_revision = 0)
    ),
    'students_without_position', (select count(*) from public.students where position = 0),
    -- STEP 5b's numbers, as an after-the-fact check rather than only a notice.
    -- The two that matter are streams_teacher_ref and assessments_academic_year /
    -- assessments_term: a non-zero value there means the Release 3 read path
    -- would show less than the blob does today (the read falls back to
    -- stream_subjects.teacher_ref for a subject link, and to the row's own uuid
    -- for a year/term, so a missing ref degrades rather than disappears).
    -- A non-zero academic_years_blob_id / terms_blob_id only means the blob never
    -- gave that row an id of its own.
    'contract_columns_unfilled', jsonb_build_object(
      'streams_teacher_ref',        (select count(*) from public.streams         where teacher_ref is null),
      'stream_subjects_category',   (select count(*) from public.stream_subjects where category is null),
      'assessments_academic_year',  (select count(*) from public.assessments     where academic_year_ref is null),
      'assessments_term',           (select count(*) from public.assessments     where term_ref is null),
      'academic_years_blob_id',     (select count(*) from public.academic_years  where blob_id is null),
      'terms_blob_id',              (select count(*) from public.terms           where blob_id is null)
    ),
    'duplicate_blob_ids', greatest(
      (select count(*) from (
         select blob_id from public.students where blob_id is not null group by blob_id having count(*) > 1
       ) d),
      (select count(*) from (
         select blob_id from public.assessments where blob_id is not null group by blob_id having count(*) > 1
       ) d)
    )
  ) as checks;

-- PostgREST caches the schema. Without this the new columns and the new
-- function are not visible to the service-role calls the app makes until it
-- reloads on its own (the same window 006's header warns about).
notify pgrst, 'reload schema';


-- ============================================================================
-- STEP 6: run this ONLY after the Release 3 code is deployed, the app has been
-- verified, and every open tab has been reloaded. See the ORDER TO RUN IT IN
-- note at the top. The archive in STEP 5 is the way back.
--
-- What it does: stops the blob carrying a second, lagging copy of the structure
-- and of every mark, which is what made a structural save 900 KB and let a
-- stale save write old marks back over newer ones.
-- ============================================================================
-- update public.school_state
--    set classes = '[]'::jsonb,
--        revision = revision + 1,
--        updated_at = now()
--  where id = 'default';

-- Check afterwards: blob_classes must be 0 and the row size must have collapsed.
--   select id, revision, pg_column_size(classes) as classes_bytes,
--          pg_column_size(school_state.*) as row_bytes
--     from public.school_state where id = 'default';
-- ============================================================================


-- ============================================================================
-- STEP 7: also only after the Release 3 code is deployed.
--
-- 003's structural sync built the rows FROM the blob's classes array, and it
-- prunes: public.seed_relational_from_state() deletes every student and
-- assessment the blob does not mention, and public.sync_relational_structure()
-- is the fingerprinted wrapper the Release 2 save path called. Release 3 calls
-- neither, so both are dead - but the wrapper is not harmless dead code. Once
-- STEP 6 has emptied the array it reads, a call would find no students and no
-- assessments in the blob and try to delete every row, and there is no call site
-- left that would make that visible before it happened.
--
-- public.seed_relational_from_state() itself is deliberately NOT dropped: the
-- same emptiness makes it abort rather than delete (003 checks for exactly this
-- - "the blob lost a whole table"), so it cannot do that damage on its own, and
-- it is the only thing that can rebuild the rows if the blob is ever restored
-- from public.school_state_archive_008.
-- ============================================================================
-- drop function if exists public.sync_relational_structure(text);
-- drop table if exists public.relational_sync_state;

-- Check afterwards: sync_relational_structure must be gone and
-- seed_relational_from_state must still be there.
--   select proname from pg_proc p join pg_namespace n on n.oid = p.pronamespace
--    where n.nspname = 'public' and proname in ('sync_relational_structure', 'seed_relational_from_state')
--    order by proname;
-- ============================================================================

