-- MBA Wrapped — step 1: the table. Run once in the Supabase SQL editor. Safe to run again.
--
-- One row per student, holding that student's Wrapped numbers (made from the timetable and
-- course lists, offline). The /wrapped page (app/wrapped/route.ts) reads the signed-in
-- student's own row and nothing else; Home shows the Wrapped banner only to students who
-- have a row. So WHO HAS A ROW IS WHO SEES WRAPPED:
--   trial  -> load rows for ACAD members only
--   launch -> load rows for the whole batch
--   off    -> delete from public.wrapped;
--
-- Rows are loaded by pasting a generated SQL file (kept off GitHub: it holds real student
-- data) into the SQL editor. No student can insert, change or delete rows: there are only
-- read policies, and the service role / SQL editor bypass RLS.

create table if not exists public.wrapped (
  reg_no text primary key references public.students(reg_no) on delete cascade,
  data jsonb not null,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

alter table public.wrapped enable row level security;

-- A student reads only their own row, matched through their own students row.
drop policy if exists "students see own wrapped" on public.wrapped;
create policy "students see own wrapped" on public.wrapped
  for select to authenticated
  using (reg_no = (select s.reg_no from public.students s where s.auth_user_id = auth.uid()));

-- Check: should say 0 rows until you load some (step 2).
select count(*) as wrapped_rows from public.wrapped;
