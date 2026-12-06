-- 自己服务器 / 本机上的 PostgreSQL 先执行这一份，再按顺序执行 drizzle/migrations 里的文件（scripts/selfhost-migrate.mjs 会一次做完）。
-- 作用：补上云端自带、而普通 PostgreSQL 没有的几样东西，让同一套表结构和“只能看到自己的数据”的规则原样生效。
DO $$ BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'authenticated') THEN CREATE ROLE authenticated NOLOGIN; END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'anon') THEN CREATE ROLE anon NOLOGIN; END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'service_role') THEN CREATE ROLE service_role NOLOGIN; END IF;
END $$;
DO $$ BEGIN EXECUTE format('GRANT authenticated TO %I', current_user); END $$;
GRANT USAGE ON SCHEMA public TO authenticated;
CREATE SCHEMA IF NOT EXISTS auth;
GRANT USAGE ON SCHEMA auth TO authenticated;
CREATE OR REPLACE FUNCTION auth.uid() RETURNS uuid LANGUAGE sql STABLE AS $$ SELECT nullif(current_setting('request.jwt.claim.sub', true), '')::uuid $$;
GRANT EXECUTE ON FUNCTION auth.uid() TO authenticated;

-- 登录账号：只有服务端登录流程读写，登录后的身份（authenticated）没有任何权限。
CREATE TABLE IF NOT EXISTS public.workbench_accounts (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  provider text NOT NULL,
  external_id text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  last_login_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (provider, external_id)
);
ALTER TABLE public.workbench_accounts ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON public.workbench_accounts FROM authenticated, anon, PUBLIC;
CREATE TABLE IF NOT EXISTS public.selfhost_migrations (name text PRIMARY KEY, applied_at timestamptz NOT NULL DEFAULT now());
REVOKE ALL ON public.selfhost_migrations FROM authenticated, anon, PUBLIC;
