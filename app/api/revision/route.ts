import { NextResponse } from 'next/server';
import { getRevisions } from '../../../server/supabase-db';

// The cheap "has anything changed?" probe.
//
// A browser cannot poll /api/classes to find out: that read is ~1.4 MB, so
// a tab asking every five minutes spends ~17 MB an hour to be told nothing
// changed - ~114 GB a month across 40 teachers. This answers the same question
// for ~120 bytes, so polling stays frequent and the expensive read happens only
// when a counter actually moves.
//
// It is a separate route rather than a query parameter on /api/classes because
// SWR caches by key: a probe that shared the key would either replace the
// cached school with a body that has no classes in it, or force a new cache
// entry per revision and defeat the deduplication.
export async function GET() {
  try {
    return NextResponse.json(await getRevisions());
  } catch (error) {
    // A probe is not worth an error state in the UI: the client treats a failed
    // probe as "no news" and keeps the data it has. It is logged because a probe
    // failing usually means the database is unreachable, which the next real
    // read will also report.
    console.error('Failed to read revisions:', error);
    return NextResponse.json({ error: 'Revision read failed' }, { status: 500 });
  }
}
