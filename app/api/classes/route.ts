import { NextResponse } from 'next/server';
import { serializeClassesWithRevision, upsertClasses } from '../../../server/supabase-db';
import type { ClassItem } from '../../../app/context/SchoolDataContext';

export async function GET(request: Request) {
  try {
    // `revision` rides along with the classes: it is the version of the school
    // the browser is now holding, and the POST below expects it back.
    //
    // `?students=none` is the scoped read a page opts into when it is showing one
    // class and will ask for that class's students separately (GET /api/students).
    // The classes come back marked `studentsLoaded: false`, which is what stops a
    // later save from reading their empty lists as "every student was deleted".
    const scoped = new URL(request.url).searchParams.get('students') === 'none';
    const payload = await serializeClassesWithRevision({ includeStudents: !scoped });
    return NextResponse.json(payload);
  } catch (error) {
    console.error('Failed to serialize classes:', error);
    return NextResponse.json({ error: 'Serialization failed' }, { status: 500 });
  }
}

export async function POST(request: Request) {
  try {
    const body = await request.json() as { revision?: number; classes?: ClassItem[] } | ClassItem[];

    // A tab that was already open when this deployed is still running the older
    // client, and that client posts the classes as a bare array. Reading both
    // shapes means such a tab keeps saving exactly as it does today instead of
    // failing with a 400 until its user happens to reload - and teachers keep
    // their tabs open all day. It carries no revision, so it saves unguarded,
    // which is what it did before.
    const classes = Array.isArray(body) ? body : body?.classes;
    const expectedRevision = Array.isArray(body) ? undefined : body?.revision;

    if (!Array.isArray(classes)) {
      return NextResponse.json({ error: 'Expected { revision, classes }' }, { status: 400 });
    }

    // The caller's revision is the guard, but only as a starting point: the write
    // itself is a diff against the rows as they are, and each changed row carries
    // its own revision check. A row that moved since this tab loaded is left
    // alone and named in `conflicts`.
    const { revision, conflicts } = await upsertClasses(classes, false, expectedRevision);
    // Do not re-read the full state here. The caller already holds the exact
    // payload it just sent, and an extra read of the structure doubles the disk
    // IO of every save. The revision is the one exception: the caller needs it to
    // be able to save again.
    //
    // `conflicts` being non-empty is not a failed save. The entities that did not
    // conflict are committed, so this stays a 200 and the caller reports which
    // entities it could not write - refusing the whole save would throw away the
    // work that succeeded alongside the work that did not.
    return NextResponse.json({ success: true, revision, conflicts }, { status: 200 });
  } catch (error) {
    console.error('Failed to upsert classes:', error);
    const message = error instanceof Error ? error.message : String(error);
    return NextResponse.json({
      error: 'Database update failed',
      details: message
    }, { status: 400 });
  }
}

// DELETE all classes (for full reset)
export async function DELETE() {
  try {
    await upsertClasses([], true);
    return NextResponse.json({ success: true });
  } catch (error) {
    console.error('Failed to delete classes:', error);
    return NextResponse.json({ error: (error as Error).message }, { status: 400 });
  }
}
