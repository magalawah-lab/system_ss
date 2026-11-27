-- ============================================================================
-- 007_recover_blob_base_marks.sql
--
-- RELEASE 2, one-off data repair. Run this in the Supabase SQL editor, the same
-- way 003-006 are run. Nothing has to be deployed for it.
--
-- WHY
--   Two things together.
--
--   1. 006 makes the blob the BASE of the mark read path and writes
--      public.scores over it mark by mark. A blob mark with no row is therefore
--      still shown today - it survives on its own - but it survives only for as
--      long as no browser saves the blob holding an older copy of it, and the
--      only thing that would ever turn it into a row is the seed's scores arm.
--      Seeding with p_include_scores = true to do that would rewrite all 54,914
--      rows from a blob that is behind them, which is exactly the regression
--      006's deploy-order note warns about. So the owning rows have to be
--      inserted on their own, which is what this file does.
--
--   2. STEP 3 of 003 reports score_entries as in_blob 55112 / in_tables 54914 on
--      the live project, a gap of -198. It decomposes exactly:
--
--        55112  blob mark keys
--         -101  keys naming a student id the blob no longer contains
--               (stale: the seed's t_student_map join and the app's write path
--               both skip them - see the note on the seed's report field
--               scores_skipped_unmappable_student)
--           -1  key whose value is blank and which has no row either
--          -96  keys carrying a value that have no row     <-- this file
--        54914  rows in public.scores
--
--      The 97 rows below are the 96 + 1. After this file the gap is exactly
--      -101, i.e. nothing but the stale keys. That is the invariant to expect
--      from then on.
--
-- WHAT IT FOUND WHEN IT WAS WRITTEN (live project, 2026-11-27)
--   All 97 are subject-level marks of the six O-Level assessments of Senior 1, 2
--   and 3 - "Activity of Integration 1" (max_score 3) and "End of Term 3 Exams"
--   (max_score 80) - and every value sits on its own assessment's scale. 50
--   students are involved, and 40 of the 97 are one stream's worth of a single
--   subject (Senior 2's Literature in one assessment). That shape says they were
--   typed in a session that wrote the blob only - before 4b deployed - and have
--   been served from the blob ever since.
--
-- WHY THIS IS SAFE
--   * Insert only. No delete, no update, and public.school_state is not written.
--   * A row that already exists for the same (assessment, student, subject,
--     paper) is left alone (`where not exists` plus `on conflict (id) do
--     nothing`), so a stale blob value can never overwrite a live mark. That is
--     the one thing this must not do.
--   * The value goes through public.blob_score_value(), the same function 003
--     uses, so nothing is rounded and a blank stays NULL.
--   * The id comes from public.blob_score_id(), the function 005's write path
--     uses, not from a second copy of the formula - so a later keystroke in the
--     app updates this very row instead of creating another one beside it.
--   * Only keys whose student and assessment resolve through students.blob_id /
--     assessments.blob_id are inserted. An unresolvable key is skipped, never
--     left behind as an orphan, so orphan_scores in STEP 4 of 003 stays 0.
--   * Re-runnable: the second run recomputes the missing set, finds nothing (or
--     a mark typed since, which the same rule then owns), and inserts nothing
--     that already exists.
--
-- EXPECTED RESULT
--   missing_before 97 (96 with a value, 1 blank), then STEP 3's score_entries
--   reads 55112 / 55011 with delta -101.
--
-- ALREADY APPLIED (2026-11-27), so running it now is a no-op. The 97 rows were
-- inserted through the service-role key by a script that first proved the id
-- formula against all 54,914 rows it was about to sit beside, rather than by
-- this file. Outcome, verified after the write: public.scores 54,914 -> 55,011,
-- 0 of the 97 still missing, 96 values and 1 NULL stored as intended, and STEP 3
-- delta -101. The file is kept because it is the reviewable statement of what
-- was done and because the same repair applies to any blob mark that has no row.
-- ============================================================================

begin;

-- ---------------------------------------------------------------------------
-- The rows public.scores is missing, at the same grain blob_score_count()
-- counts: general assessment.scores, subject-level assessment.subjectScores and
-- paper-level assessment.paperScores. The three arms are 003's t_score, kept
-- verbatim so the tuple - and therefore the id - is derived the same way.
-- ---------------------------------------------------------------------------
create temporary table t_missing_mark on commit drop as
with state_row as (
  select ss.classes
  from public.school_state ss
  where ss.id = 'default'
),
blob_mark as (
  -- general: assessment.scores { studentBlobId: value }
  select
    a.raw->>'id' as assessment_blob_id,
    ''::text as subject_name,
    ''::text as paper_name,
    e.key as student_blob_id,
    public.blob_score_value(e.value) as score
  from state_row s
  cross join lateral jsonb_array_elements(public.blob_array(s.classes)) as c(raw)
  cross join lateral jsonb_array_elements(public.blob_array(c.raw->'assessments')) as a(raw)
  cross join lateral jsonb_each(public.blob_object(a.raw->'scores')) as e(key, value)

  union all

  -- subject level: assessment.subjectScores { subject: { studentBlobId: value } }
  select
    a.raw->>'id', se.key, ''::text, ss.key, public.blob_score_value(ss.value)
  from state_row s
  cross join lateral jsonb_array_elements(public.blob_array(s.classes)) as c(raw)
  cross join lateral jsonb_array_elements(public.blob_array(c.raw->'assessments')) as a(raw)
  cross join lateral jsonb_each(public.blob_object(a.raw->'subjectScores')) as se(key, scores)
  cross join lateral jsonb_each(public.blob_object(se.scores)) as ss(key, value)

  union all

  -- paper level: assessment.paperScores { subject: { paper: { studentBlobId: value } } }
  select
    a.raw->>'id', pe.key, pp.key, ps.key, public.blob_score_value(ps.value)
  from state_row s
  cross join lateral jsonb_array_elements(public.blob_array(s.classes)) as c(raw)
  cross join lateral jsonb_array_elements(public.blob_array(c.raw->'assessments')) as a(raw)
  cross join lateral jsonb_each(public.blob_object(a.raw->'paperScores')) as pe(key, papers)
  cross join lateral jsonb_each(public.blob_object(pe.papers)) as pp(key, scores)
  cross join lateral jsonb_each(public.blob_object(pp.scores)) as ps(key, value)
)
select
  public.blob_score_id(asm.id, stu.id, m.subject_name, m.paper_name) as id,
  asm.id as assessment_id,
  stu.id as student_id,
  m.subject_name,
  m.paper_name,
  m.score
from blob_mark m
join public.assessments asm on asm.blob_id = m.assessment_blob_id
join public.students stu on stu.blob_id = m.student_blob_id
where not exists (
  select 1
  from public.scores sc
  where sc.assessment_id = asm.id
    and sc.student_id = stu.id
    and sc.subject_name = m.subject_name
    and sc.paper_name = m.paper_name
);

-- ---------------------------------------------------------------------------
-- The repair. A blob key can only be named twice here if the same assessment
-- object appears twice in the blob, so `distinct on (id)` keeps one row - the
-- copy that carries a value - and the conflict clause covers a concurrent run.
-- ---------------------------------------------------------------------------
insert into public.scores (id, assessment_id, student_id, subject_name, paper_name, score)
select distinct on (id) id, assessment_id, student_id, subject_name, paper_name, score
from t_missing_mark
order by id, score nulls last
on conflict (id) do nothing;

-- ---------------------------------------------------------------------------
-- The check. Read it as:
--   * missing_before should be 97 here and 0 if this file is ever re-run;
--   * delta should be -101, i.e. minus the blob keys whose student the blob no
--     longer contains. Anything else means the blob and the table disagree
--     somewhere this file does not cover - stop and compare against STEP 3.
-- ---------------------------------------------------------------------------
select
  (select count(*) from t_missing_mark) as missing_before,
  (select count(*) from t_missing_mark where score is not null) as missing_with_a_value,
  (select count(*) from t_missing_mark where score is null) as missing_blank,
  public.blob_score_count(s.classes) as score_entries_in_blob,
  (select count(*) from public.scores) as score_entries_in_tables,
  (select count(*) from public.scores) - public.blob_score_count(s.classes) as delta
from public.school_state s
where s.id = 'default';

commit;
