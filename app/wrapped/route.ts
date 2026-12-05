// app/wrapped/route.ts
//
// MBA Wrapped: a full-screen, story-style look back at the student's two years of classes.
// Served as one HTML page rather than a React page because the design is a self-contained
// canvas/animation piece (built and tested outside the portal, see lib/wrapped/template.ts).
//
// Who sees it: only a student with a row in public.wrapped (supabase/wrapped/step1_table.sql).
// Anyone else is sent back to Home. The row is read with the student's own session, so RLS
// only ever returns their own row; we also match it to their reg_no as a second check.
// The page that goes out contains that one student's data and nobody else's.

import { NextResponse } from 'next/server';
import { createClient } from '@/lib/supabase/server';
import { WRAPPED_TEMPLATE } from '@/lib/wrapped/template';

export const dynamic = 'force-dynamic';

export async function GET(request: Request) {
  const supabase = createClient();
  const {
    data: { user }
  } = await supabase.auth.getUser();
  if (!user) return NextResponse.redirect(new URL('/login', request.url));

  const { data: student } = await supabase.from('students').select('reg_no').single();
  if (!student?.reg_no) return NextResponse.redirect(new URL('/home', request.url));

  const { data: row } = await supabase
    .from('wrapped')
    .select('reg_no, data')
    .eq('reg_no', student.reg_no)
    .maybeSingle();
  if (!row) return NextResponse.redirect(new URL('/home', request.url));

  // `<` escaped so nothing in the data can close the <script> it sits in. Function
  // replacers, because a string replacement would treat `$&` etc. in the data as patterns.
  const json = (v: unknown) => JSON.stringify(v).replace(/</g, '\\u003c');
  const html = WRAPPED_TEMPLATE.replace('/*DATA*/', () => json({ [row.reg_no]: row.data })).replace(
    '/*SEC*/',
    () => json(row.reg_no)
  );

  return new NextResponse(html, {
    headers: {
      'content-type': 'text/html; charset=utf-8',
      'cache-control': 'private, no-store',
      'x-robots-tag': 'noindex'
    }
  });
}
