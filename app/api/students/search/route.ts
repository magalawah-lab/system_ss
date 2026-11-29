import { NextResponse } from 'next/server';
import { searchStudents } from '../../../../server/supabase-db';

// The header search.
//
// It answers the same question the browser used to answer for itself by walking
// every student in the tab, and it exists because a page can now be read without
// the school's students: a search over what this tab is holding would quietly
// only find the one class it is showing.
export async function GET(request: Request) {
  try {
    const { searchParams } = new URL(request.url);
    const query = (searchParams.get('q') || '').trim();
    const limit = Number(searchParams.get('limit')) || 10;

    if (!query) return NextResponse.json([]);

    return NextResponse.json(await searchStudents(query, limit));
  } catch (error) {
    console.error('Student search error:', error);
    return NextResponse.json({ error: error instanceof Error ? error.message : String(error) }, { status: 503 });
  }
}
