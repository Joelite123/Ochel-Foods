create table if not exists public.surveys (
  id uuid primary key default gen_random_uuid(),
  title text not null,
  intro_text text,
  is_active boolean not null default false,
  starts_at timestamptz,
  ends_at timestamptz,
  audience text not null default 'everyone'
    check (audience in ('everyone', 'new', 'returning')),
  "trigger" text not null default 'on_load'
    check ("trigger" in ('on_load', 'after_delay', 'first_add_to_cart', 'after_order')),
  delay_seconds int not null default 10 check (delay_seconds >= 0),
  reshow_after_days int check (reshow_after_days is null or reshow_after_days >= 0),
  created_at timestamptz not null default now()
);

create table if not exists public.survey_questions (
  id uuid primary key default gen_random_uuid(),
  survey_id uuid not null references public.surveys(id) on delete cascade,
  position int not null check (position > 0),
  question_text text not null,
  "type" text not null check ("type" in ('single', 'multiple', 'rating', 'text')),
  options jsonb not null default '[]'::jsonb,
  is_required boolean not null default true
);

create table if not exists public.survey_responses (
  id uuid primary key default gen_random_uuid(),
  survey_id uuid not null references public.surveys(id) on delete cascade,
  visitor_id text not null,
  user_id uuid,
  answers jsonb not null,
  created_at timestamptz not null default now()
);

create index if not exists survey_questions_survey_position_idx
  on public.survey_questions (survey_id, position);
create index if not exists survey_responses_survey_created_at_idx
  on public.survey_responses (survey_id, created_at desc, id desc);

alter table public.surveys enable row level security;
alter table public.survey_questions enable row level security;
alter table public.survey_responses enable row level security;

drop policy if exists "Public can read active surveys" on public.surveys;
create policy "Public can read active surveys"
  on public.surveys for select to anon, authenticated
  using (
    is_active
    and (starts_at is null or starts_at <= now())
    and (ends_at is null or ends_at >= now())
  );

drop policy if exists "Admins can manage surveys" on public.surveys;
create policy "Admins can manage surveys"
  on public.surveys for all to authenticated
  using (public.is_admin())
  with check (public.is_admin());

drop policy if exists "Public can read questions for active surveys" on public.survey_questions;
create policy "Public can read questions for active surveys"
  on public.survey_questions for select to anon, authenticated
  using (
    exists (
      select 1
      from public.surveys s
      where s.id = survey_questions.survey_id
        and s.is_active
        and (s.starts_at is null or s.starts_at <= now())
        and (s.ends_at is null or s.ends_at >= now())
    )
  );

drop policy if exists "Admins can manage survey questions" on public.survey_questions;
create policy "Admins can manage survey questions"
  on public.survey_questions for all to authenticated
  using (public.is_admin())
  with check (public.is_admin());

drop policy if exists "Public can submit survey responses" on public.survey_responses;
create policy "Public can submit survey responses"
  on public.survey_responses for insert to anon, authenticated
  with check (
    (user_id is null or user_id = auth.uid())
    and exists (
      select 1
      from public.surveys s
      where s.id = survey_responses.survey_id
        and s.is_active
        and (s.starts_at is null or s.starts_at <= now())
        and (s.ends_at is null or s.ends_at >= now())
    )
  );

drop policy if exists "Admins can manage survey responses" on public.survey_responses;
create policy "Admins can manage survey responses"
  on public.survey_responses for all to authenticated
  using (public.is_admin())
  with check (public.is_admin());
