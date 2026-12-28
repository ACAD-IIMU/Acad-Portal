// app/api/sr-elections/runoff-vote/route.ts
//
// One vote in a tie-break re-election (lib/srElections.ts `runoffs`). Separate
// from /api/sr-elections/vote on purpose: that route and its freeze are for the
// main vote and stay exactly as they are. Here the rules are narrower:
//   - the runoff must be open right now (its own opensAt / closesAt);
//   - the student must be enrolled in that exact course + section;
//   - the candidate must be one of the runoff's named, nominated candidates;
//   - one vote per student per runoff, final.

import { NextResponse } from 'next/server';
import { createClient, createAdminClient } from '@/lib/supabase/server';
import { runoffTableForTerm } from '@/app/sr-elections/voteTable';
import { formatSrTime, srElectionFor, srRunoffState } from '@/lib/srElections';

export async function POST(req: Request) {
  const supabase = createClient();

  const {
    data: { user }
  } = await supabase.auth.getUser();
  if (!user) return NextResponse.json({ error: 'Not signed in' }, { status: 401 });

  const { data: student } = await supabase
    .from('students')
    .select('id, cohort')
    .eq('auth_user_id', user.id)
    .single();
  if (!student) return NextResponse.json({ error: 'Student record not found' }, { status: 404 });

  let body: { term?: string; subjectId?: string; sectionId?: string | null; candidateStudentId?: string };
  try {
    body = await req.json();
  } catch {
    return NextResponse.json({ error: 'Invalid request body' }, { status: 400 });
  }
  const { term, subjectId, candidateStudentId } = body;
  const sectionId = body.sectionId ?? null;
  if (!term || !subjectId || !candidateStudentId) {
    return NextResponse.json({ error: 'Missing fields' }, { status: 400 });
  }

  const election = srElectionFor(student.cohort);
  if (term !== election.term) {
    return NextResponse.json({ error: `Re-election is only for ${election.term}` }, { status: 400 });
  }

  // The student's own enrollment decides which runoff (if any) this is.
  const { data: enrollments, error: enrollErr } = await supabase
    .from('enrollments')
    .select('subject_id, section_id, subjects(name), sections(section_label)')
    .eq('student_id', student.id)
    .eq('term', term);
  if (enrollErr) {
    return NextResponse.json({ error: 'Failed to load enrollments', detail: enrollErr.message }, { status: 500 });
  }
  const enrollment = (enrollments ?? []).find(
    (e: any) => e.subject_id === subjectId && (e.section_id ?? null) === sectionId
  ) as any;
  const runoff = (election.runoffs ?? []).find(
    (r) => r.course === enrollment?.subjects?.name && r.section === enrollment?.sections?.section_label
  );
  if (!enrollment || !runoff) {
    return NextResponse.json({ error: 'There is no re-election for your section.' }, { status: 403 });
  }

  const state = srRunoffState(runoff);
  if (state !== 'open') {
    return NextResponse.json(
      {
        error:
          state === 'upcoming'
            ? `Re-election voting opens on ${formatSrTime(runoff.opensAt)}.`
            : 'Re-election voting has closed.'
      },
      { status: 403 }
    );
  }

  // The candidate must be one of the named tied contestants AND a real nominee.
  const admin = createAdminClient();
  const { data: candidates } = await admin
    .from('students')
    .select('id')
    .in('reg_no', runoff.candidateRegNos);
  const allowedIds = new Set((candidates ?? []).map((c: any) => c.id));
  if (!allowedIds.has(candidateStudentId)) {
    return NextResponse.json({ error: 'Invalid candidate selection' }, { status: 400 });
  }
  let nomQuery = admin
    .from('sr_nominations')
    .select('student_id', { count: 'exact', head: true })
    .eq('term', term)
    .eq('subject_id', subjectId)
    .eq('student_id', candidateStudentId);
  nomQuery = sectionId ? nomQuery.eq('section_id', sectionId) : nomQuery.is('section_id', null);
  const { count: nomCount } = await nomQuery;
  if ((nomCount ?? 0) === 0) {
    return NextResponse.json({ error: 'Invalid candidate selection' }, { status: 400 });
  }

  const table = runoffTableForTerm(term);

  // THE FREEZE: one re-election vote per student per course, final.
  const { count: existing, error: existingErr } = await supabase
    .from(table)
    .select('student_id', { count: 'exact', head: true })
    .eq('student_id', student.id)
    .eq('subject_id', subjectId);
  if (existingErr) {
    return NextResponse.json({ error: 'Failed to check existing vote', detail: existingErr.message }, { status: 500 });
  }
  if ((existing ?? 0) > 0) {
    return NextResponse.json({ error: 'You have already voted in this re-election — it cannot be changed.' }, { status: 409 });
  }

  const { error: insertErr } = await supabase.from(table).insert({
    student_id: student.id,
    subject_id: subjectId,
    section_id: sectionId,
    candidate_student_id: candidateStudentId
  });
  if (insertErr) {
    const duplicate = (insertErr as any).code === '23505';
    return NextResponse.json(
      duplicate
        ? { error: 'You have already voted in this re-election — it cannot be changed.' }
        : { error: 'Failed to submit vote', detail: insertErr.message },
      { status: duplicate ? 409 : 500 }
    );
  }

  return NextResponse.json({ ok: true });
}
