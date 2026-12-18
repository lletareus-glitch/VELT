-- ============================================================================
-- VELT Licensing, Hardware Registry & Release Backend Schema
-- Target: PostgreSQL 15+ (Supabase) + FastAPI (Render)
--
-- Security model:
--   * All tables enable RLS with NO anon/authenticated policies (deny-by-default
--     against accidental exposure through Supabase PostgREST).
--   * FastAPI connects exclusively via the server-side `service_role` (BYPASSRLS)
--     or a dedicated database role `velt_backend` granted explicit privileges.
--   * Ed25519 private signing keys are NEVER stored in PostgreSQL; keep them
--     exclusively in KMS / Render encrypted environment variables.
--   * Per-device HMAC secrets (`device_secret`) are stored using AES-256-GCM
--     envelope encryption (`secret_ciphertext`, `secret_nonce`, `secret_tag`,
--     `kek_version`) where the KEK lives outside the database (env/KMS).
-- ============================================================================

create extension if not exists pgcrypto;

-- Dedicated trigger helper with immutable empty search_path
create or replace function public.set_updated_at()
returns trigger
language plpgsql
set search_path = ''
as $$
begin
  new.updated_at = pg_catalog.now();
  return new;
end;
$$;

-- ----------------------------------------------------------------------------
-- 1. Customers (schools, studios, institutions, integrators)
-- ----------------------------------------------------------------------------
create table public.customers (
  id uuid primary key default gen_random_uuid(),
  name text not null,
  contact_email text not null,
  organization_type text not null default 'school'
    check (organization_type in ('school', 'university', 'studio', 'exhibition', 'partner', 'other')),
  country_code text,
  notes text,
  is_active boolean not null default true,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

create index customers_contact_email_idx on public.customers (lower(contact_email));

create trigger customers_set_updated_at
  before update on public.customers
  for each row execute function public.set_updated_at();

-- ----------------------------------------------------------------------------
-- 2. Modules catalog (paid/optional feature flags matching LicenseModuleId)
-- ----------------------------------------------------------------------------
create table public.modules (
  id bigint generated always as identity primary key,
  slug text not null unique
    check (slug ~ '^[a-z0-9_]+$'),
  display_name text not null,
  description text,
  is_default boolean not null default false,
  created_at timestamptz not null default now()
);

insert into public.modules (slug, display_name, description, is_default) values
  ('core', 'Core Studio', 'Базовый холст, стандартные кисти и экспорт PNG', true),
  ('pro_brushes', 'Pro Brushes', 'Расширенные художественные кисти и эффекты', false),
  ('custom_stamps', 'Custom Stamps', 'Пользовательские трафареты и библиотеки штампов', false),
  ('text_fx', 'Text FX', 'Расширенные стили текста вдоль кривой', false),
  ('multi_controller', 'Multi-Controller', 'Одновременная работа с несколькими баллончиками', false),
  ('kiosk_branding', 'Kiosk Branding', 'Брендирование и настройки стенда для мероприятий', false),
  ('classroom_sync', 'Classroom Sync', 'Экспорт работ и интеграция с учебной средой', false)
on conflict (slug) do nothing;

-- ----------------------------------------------------------------------------
-- 3. Licenses (1 license -> 1 bound PC HWID at a time, transferable via server)
-- ----------------------------------------------------------------------------
create table public.licenses (
  id uuid primary key default gen_random_uuid(),
  customer_id uuid not null references public.customers (id) on delete restrict,
  -- SHA-256 hex of normalized activation key (plaintext key shown once at issuance)
  license_key_hash text not null unique,
  -- Non-sensitive display prefix for admin/support search (e.g. "VELT-9A2F")
  license_key_prefix text not null,
  plan text not null default 'school_single',
  status text not null default 'pending'
    check (status in ('pending', 'active', 'suspended', 'revoked', 'expired')),
  max_controllers integer not null default 1 check (max_controllers >= 0 and max_controllers <= 16),
  max_transfers integer not null default 3 check (max_transfers >= 0),
  transfer_seq integer not null default 0 check (transfer_seq >= 0),
  -- Bound machine HWID snapshot (salted hashes only, populated on activation)
  hwid_version smallint,
  hwid_composite_hash text,
  hwid_factors jsonb,
  hwid_min_match_score numeric(3, 2) not null default 0.65
    check (hwid_min_match_score > 0 and hwid_min_match_score <= 1),
  -- Ed25519 key identifier used for the latest signed `license.velt`
  signing_kid text not null default 'velt-ed25519-2026-01',
  -- Unique per-license/build watermark tag for leak tracing
  watermark_id text not null unique,
  issued_at timestamptz not null default now(),
  activated_at timestamptz,
  expires_at timestamptz,
  grace_until timestamptz,
  revoked_at timestamptz,
  revoked_reason text,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  constraint licenses_revoked_at_check check (status <> 'revoked' or revoked_at is not null),
  constraint licenses_active_hwid_check check (
    status <> 'active' or (activated_at is not null and hwid_composite_hash is not null)
  )
);

create index licenses_customer_id_idx on public.licenses (customer_id);
create index licenses_status_idx on public.licenses (status);
create index licenses_hwid_composite_idx on public.licenses (hwid_composite_hash)
  where hwid_composite_hash is not null;

create trigger licenses_set_updated_at
  before update on public.licenses
  for each row execute function public.set_updated_at();

-- ----------------------------------------------------------------------------
-- 4. License <-> Modules (many-to-many entitlements)
-- ----------------------------------------------------------------------------
create table public.license_modules (
  license_id uuid not null references public.licenses (id) on delete cascade,
  module_id bigint not null references public.modules (id) on delete restrict,
  granted_at timestamptz not null default now(),
  expires_at timestamptz,
  primary key (license_id, module_id)
);

create index license_modules_module_id_idx on public.license_modules (module_id);

-- ----------------------------------------------------------------------------
-- 5. Hardware Controllers (ESP32-C3 spray cans)
-- ----------------------------------------------------------------------------
create table public.devices (
  id uuid primary key default gen_random_uuid(),
  device_serial text not null unique,
  hardware_rev text not null default 'esp32c3-r1',
  firmware_version text,
  auth_alg text not null default 'hmac-sha256-v1'
    check (auth_alg in ('hmac-sha256-v1', 'ecdsa-p256-v2')),
  -- Envelope-encrypted 32-byte HMAC secret (AES-256-GCM under server KEK)
  secret_ciphertext bytea,
  secret_nonce bytea,
  secret_tag bytea,
  kek_version integer not null default 1,
  -- Optional asymmetric public key (reserved for `ecdsa-p256-v2` in future rev)
  public_key_pem text,
  -- Optional ownership/pairing to a customer and active license
  customer_id uuid references public.customers (id) on delete set null,
  license_id uuid references public.licenses (id) on delete set null,
  status text not null default 'provisioned'
    check (status in ('provisioned', 'paired', 'rma', 'revoked', 'retired')),
  provisioned_at timestamptz not null default now(),
  last_seen_at timestamptz,
  notes text,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  constraint devices_hmac_secret_present check (
    auth_alg <> 'hmac-sha256-v1'
    or (
      secret_ciphertext is not null
      and octet_length(secret_ciphertext) >= 16
      and secret_nonce is not null
      and octet_length(secret_nonce) = 12
      and secret_tag is not null
      and octet_length(secret_tag) = 16
    )
  ),
  constraint devices_ecdsa_pubkey_present check (
    auth_alg <> 'ecdsa-p256-v2'
    or (public_key_pem is not null and length(trim(public_key_pem)) > 0)
  ),
  constraint devices_paired_requires_owner check (
    status <> 'paired' or (customer_id is not null and license_id is not null)
  )
);

create index devices_customer_id_idx on public.devices (customer_id) where customer_id is not null;
create index devices_license_id_idx on public.devices (license_id) where license_id is not null;
create index devices_status_idx on public.devices (status);

create trigger devices_set_updated_at
  before update on public.devices
  for each row execute function public.set_updated_at();

-- ----------------------------------------------------------------------------
-- 6. Activation, Transfer & Audit Log (append-only)
-- ----------------------------------------------------------------------------
create table public.activation_logs (
  id bigint generated always as identity primary key,
  license_id uuid references public.licenses (id) on delete set null,
  customer_id uuid references public.customers (id) on delete set null,
  device_id uuid references public.devices (id) on delete set null,
  event_type text not null
    check (event_type in (
      'license_created',
      'activated',
      'offline_file_issued',
      'transfer_requested',
      'transferred',
      'transfer_denied',
      'revoked',
      'reactivated',
      'device_provisioned',
      'device_paired',
      'device_unpaired',
      'module_updated',
      'verification_failed'
    )),
  actor_type text not null default 'client'
    check (actor_type in ('client', 'admin', 'system')),
  actor_id text,
  hwid_composite_hash text,
  ip_address inet,
  app_version text,
  details jsonb not null default '{}'::jsonb,
  created_at timestamptz not null default now()
);

create index activation_logs_license_id_idx on public.activation_logs (license_id, created_at desc);
create index activation_logs_customer_id_idx on public.activation_logs (customer_id, created_at desc);
create index activation_logs_device_id_idx on public.activation_logs (device_id, created_at desc)
  where device_id is not null;
create index activation_logs_event_type_idx on public.activation_logs (event_type, created_at desc);

-- Enforce append-only semantics on activation_logs even for privileged callers
create or replace function public.prevent_audit_log_mutation()
returns trigger
language plpgsql
set search_path = ''
as $$
begin
  raise exception 'activation_logs is append-only; % is not permitted', tg_op;
end;
$$;

create trigger activation_logs_no_update_delete
  before update or delete on public.activation_logs
  for each row execute function public.prevent_audit_log_mutation();

-- ----------------------------------------------------------------------------
-- 7. Signed Application Releases (for Ed25519 update verification)
-- ----------------------------------------------------------------------------
create table public.app_releases (
  id uuid primary key default gen_random_uuid(),
  version text not null,
  channel text not null default 'stable'
    check (channel in ('stable', 'beta', 'internal')),
  platform text not null default 'win32-x64'
    check (platform in ('win32-x64', 'win32-arm64', 'darwin-arm64', 'darwin-x64', 'linux-x64')),
  download_url text not null,
  artifact_sha256 text not null check (artifact_sha256 ~ '^[0-9a-f]{64}$'),
  artifact_size_bytes bigint not null check (artifact_size_bytes > 0),
  manifest_json jsonb not null,
  manifest_sig_b64 text not null,
  signing_kid text not null,
  release_notes text,
  is_published boolean not null default false,
  is_mandatory boolean not null default false,
  published_at timestamptz,
  created_at timestamptz not null default now(),
  unique (version, channel, platform),
  constraint app_releases_published_at_check check (not is_published or published_at is not null)
);

create index app_releases_latest_idx on public.app_releases (channel, platform, published_at desc nulls last)
  where is_published = true;

-- ----------------------------------------------------------------------------
-- 8. Row Level Security (Deny-all for public Supabase keys)
-- ----------------------------------------------------------------------------
alter table public.customers enable row level security;
alter table public.modules enable row level security;
alter table public.licenses enable row level security;
alter table public.license_modules enable row level security;
alter table public.devices enable row level security;
alter table public.activation_logs enable row level security;
alter table public.app_releases enable row level security;

revoke all on all tables in schema public from public, anon, authenticated;
revoke all on all sequences in schema public from public, anon, authenticated;
revoke execute on all functions in schema public from public, anon, authenticated;

alter default privileges in schema public
  revoke all on tables from public, anon, authenticated;
alter default privileges in schema public
  revoke all on sequences from public, anon, authenticated;
alter default privileges in schema public
  revoke execute on functions from public, anon, authenticated;
