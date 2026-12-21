-- Combined sessions (Dec 2026) — see lib/combinedSessions.ts.
-- A session with section_id = null belongs to everyone enrolled in that subject+term,
-- whatever their section; any SR of that subject+term may manage its prereads.
-- Previously every policy required (e.section_id = s.section_id) OR (both null), so a
-- combined session of a sectioned subject (Term VI CE, sessions 1 and 4–8) matched nobody.
-- For unsectioned subjects nothing changes: their sessions and enrollments are both null.

-- 1. Students: see sessions
drop policy if exists "students see sessions they're enrolled in" on public.sessions;
create policy "students see sessions they're enrolled in" on public.sessions
  for select using (
    exists (
      select 1 from public.enrollments e
      where e.student_id = (select public.current_student_id())
        and e.subject_id = sessions.subject_id
        and e.term = sessions.term
        and (e.section_id = sessions.section_id or sessions.section_id is null)
    )
  );

-- 2. SRs: update sessions (no-preread flag)
drop policy if exists "SR can update sessions for their own subject" on public.sessions;
create policy "SR can update sessions for their own subject" on public.sessions
  for update using (
    exists (
      select 1 from public.sr_assignments sr
      where sr.subject_id = sessions.subject_id
        and sr.term = sessions.term
        and (sr.section_id = sessions.section_id or sessions.section_id is null)
        and sr.student_id = (select public.current_student_id())
    )
  );

-- 3. Students: see prereads
drop policy if exists "students see prereads for their enrolled sessions" on public.prereads;
create policy "students see prereads for their enrolled sessions" on public.prereads
  for select using (
    exists (
      select 1 from public.sessions s
      join public.enrollments e
        on e.subject_id = s.subject_id and e.term = s.term
       and (e.section_id = s.section_id or s.section_id is null)
      where s.id = prereads.session_id
        and e.student_id = (select public.current_student_id())
    )
  );

-- 4. SRs: upload prereads
drop policy if exists "only the assigned SR can upload prereads" on public.prereads;
create policy "only the assigned SR can upload prereads" on public.prereads
  for insert with check (
    exists (
      select 1 from public.sessions s
      join public.sr_assignments sr
        on sr.subject_id = s.subject_id and sr.term = s.term
       and (sr.section_id = s.section_id or s.section_id is null)
      where s.id = prereads.session_id
        and sr.student_id = (select public.current_student_id())
    )
  );

-- 5. SRs: delete their own prereads
drop policy if exists "SR can delete their own uploaded prereads" on public.prereads;
create policy "SR can delete their own uploaded prereads" on public.prereads
  for delete using (
    uploaded_by_sr = (select public.current_student_id())
    and exists (
      select 1 from public.sessions s
      join public.sr_assignments sr
        on sr.subject_id = s.subject_id and sr.term = s.term
       and (sr.section_id = s.section_id or s.section_id is null)
      where s.id = prereads.session_id
        and sr.student_id = (select public.current_student_id())
    )
  );
