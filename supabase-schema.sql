-- Run this SQL once in the Supabase SQL Editor.
create extension if not exists pgcrypto;

create table if not exists public.exam_attempts (
  id uuid primary key default gen_random_uuid(),
  student_name text not null,
  normalized_name text not null unique,
  class_name text not null,
  token_hash text not null unique,
  status text not null default 'started' check (status in ('started','completed')),
  answers jsonb,
  score integer check (score between 0 and 20),
  started_at timestamptz not null default now(),
  completed_at timestamptz,
  whatsapp_status text not null default 'pending',
  whatsapp_message_id text
);

alter table public.exam_attempts enable row level security;
revoke all on public.exam_attempts from anon, authenticated;
-- The server uses the service-role key, which bypasses RLS. Never put that key in public HTML.
