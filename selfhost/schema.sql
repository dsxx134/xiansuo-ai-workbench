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
-- 登录批次：退出登录时加一，之前发出去的会话随即作废。
ALTER TABLE public.workbench_accounts ADD COLUMN IF NOT EXISTS session_version integer NOT NULL DEFAULT 1;
ALTER TABLE public.workbench_accounts ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON public.workbench_accounts FROM authenticated, anon, PUBLIC;
CREATE TABLE IF NOT EXISTS public.selfhost_migrations (name text PRIMARY KEY, applied_at timestamptz NOT NULL DEFAULT now());
REVOKE ALL ON public.selfhost_migrations FROM authenticated, anon, PUBLIC;

-- 外部 Agent 授权（公众号登录方式下由工作台自己签发；云端由 Lovable Cloud 提供，用不到这几张表）。
-- 只有服务端授权流程读写，登录后的身份没有任何权限。
CREATE TABLE IF NOT EXISTS public.workbench_oauth_keys (kid text PRIMARY KEY, private_jwk jsonb NOT NULL, public_jwk jsonb NOT NULL, created_at timestamptz NOT NULL DEFAULT now());
CREATE TABLE IF NOT EXISTS public.workbench_oauth_clients (client_id text PRIMARY KEY, client_name text NOT NULL DEFAULT '', redirect_uris jsonb NOT NULL, created_at timestamptz NOT NULL DEFAULT now());
CREATE TABLE IF NOT EXISTS public.workbench_oauth_codes (
  code_hash text PRIMARY KEY, client_id text NOT NULL REFERENCES public.workbench_oauth_clients(client_id) ON DELETE CASCADE,
  user_id uuid NOT NULL REFERENCES public.workbench_accounts(id) ON DELETE CASCADE, session_version integer NOT NULL,
  redirect_uri text NOT NULL, code_challenge text NOT NULL, expires_at timestamptz NOT NULL);
CREATE TABLE IF NOT EXISTS public.workbench_oauth_grants (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(), client_id text NOT NULL REFERENCES public.workbench_oauth_clients(client_id) ON DELETE CASCADE,
  user_id uuid NOT NULL REFERENCES public.workbench_accounts(id) ON DELETE CASCADE, session_version integer NOT NULL,
  refresh_hash text NOT NULL UNIQUE, created_at timestamptz NOT NULL DEFAULT now(), last_used_at timestamptz NOT NULL DEFAULT now(), expires_at timestamptz NOT NULL);
CREATE INDEX IF NOT EXISTS oauth_grants_user ON public.workbench_oauth_grants(user_id);
DO $$ DECLARE t text; BEGIN
  FOREACH t IN ARRAY ARRAY['workbench_oauth_keys','workbench_oauth_clients','workbench_oauth_codes','workbench_oauth_grants'] LOOP
    EXECUTE format('ALTER TABLE public.%I ENABLE ROW LEVEL SECURITY', t);
    EXECUTE format('REVOKE ALL ON public.%I FROM authenticated, anon, PUBLIC', t);
  END LOOP;
END $$;
