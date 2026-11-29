import { NextResponse } from 'next/server';
import { upsertAssessmentScores, type ScoreMark } from '../../../../server/supabase-db';

// Release 2's mark endpoint. Accepts a batch and writes one row per mark into
// public.scores.
//
// It used to take a single mark and rewrite the entire ~900 KB school_state
// blob to store it. A batch is what makes the client's queue worth having: one
// request per debounce window instead of one per keystroke, and - because every
// mark in the batch is its own row - two teachers entering marks at the same
// time no longer touch the same row, so neither one loses their save.
export async function POST(request: Request) {
  try {
    const body = await request.json();
    const rawMarks = Array.isArray(body?.marks) ? body.marks : null;

    if (!rawMarks || rawMarks.length === 0) {
      return NextResponse.json({ error: 'Missing marks array' }, { status: 400 });
    }

    const marks: ScoreMark[] = [];
    for (const raw of rawMarks) {
      const { type, assessmentId, studentId, score, subjectName, paperName } = raw || {};

      if (!assessmentId || !studentId) {
        return NextResponse.json({ error: 'Each mark requires assessmentId and studentId' }, { status: 400 });
      }
      if (type !== 'general' && type !== 'subject' && type !== 'paper') {
        return NextResponse.json({ error: 'Each mark requires a type of general, subject or paper' }, { status: 400 });
      }
      if (type !== 'general' && !subjectName) {
        return NextResponse.json({ error: 'Subject and paper marks require subjectName' }, { status: 400 });
      }
      if (type === 'paper' && !paperName) {
        return NextResponse.json({ error: 'Paper marks require paperName' }, { status: 400 });
      }

      marks.push({
        assessmentId,
        studentId,
        type,
        score: score === undefined ? null : score,
        subjectName,
        paperName,
      });
    }

    const report = await upsertAssessmentScores(marks);

    // A mark whose student or assessment has no row cannot be written without
    // creating an orphan no read path would ever see, so the database leaves it
    // out and names it here. The usual cause is timing rather than corruption:
    // the assessment or student was added in this tab and its structural save is
    // still in flight, or it conflicted with another tab's edit and was not
    // written at all. There is nothing to repair from here - the structure has
    // exactly one home now, and re-materialising it from a stale copy would undo
    // whatever the other tab saved.
    //
    // So it is reported rather than retried: a 409 keeps the batch queued on the
    // client and surfaces it, instead of a silent success with marks missing.
    // Marks that did resolve are already committed; the retry writes the same
    // rows to the same ids, so re-sending the batch after the structure save
    // lands is safe.
    if (report.unmappedStudents.length > 0 || report.unmappedAssessments.length > 0) {
      return NextResponse.json(
        { ...report, error: 'Some marks have no matching student or assessment row' },
        { status: 409 },
      );
    }

    return NextResponse.json({ success: true, ...report });
  } catch (error) {
    console.error('Score Update API error:', error);
    return NextResponse.json({ error: (error as Error).message }, { status: 500 });
  }
}
