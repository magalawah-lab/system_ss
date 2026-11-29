import { NextResponse } from 'next/server';
import { getClassStudents } from '../../../server/supabase-db';

// One class's students, for a page that was read the school without them.
//
// The key is (level, class) because that is all the browser has to name a class
// with - a class name is only unique within a level - and the optional stream
// narrows it to one stream of that class.
export async function GET(request: Request) {
  try {
    const { searchParams } = new URL(request.url);
    const level = searchParams.get('level');
    const className = searchParams.get('class');
    const stream = searchParams.get('stream');

    if (!level || !className) {
      return NextResponse.json({ error: 'Expected ?level= and ?class=' }, { status: 400 });
    }

    const students = await getClassStudents(level, className, stream || undefined);
    return NextResponse.json(students);
  } catch (error) {
    console.error('Students GET error:', error);
    return NextResponse.json({ error: error instanceof Error ? error.message : String(error) }, { status: 503 });
  }
}
