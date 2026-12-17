-- Controle Financeiro, 17/12/2026: backup automático sem login (chave própria do backup).
-- Por quê: desde 17/12/2026 o Supabase recusa a verificação em duas etapas feita pelo Google Apps Script
-- ("mfa_ip_address_mismatch": o pedido do código e a confirmação saem do Google por endereços de internet diferentes).
-- Solução: o script do backup não faz mais login. Ele chama 3 funções do banco com uma chave longa e aleatória,
-- criada no próprio Apps Script ("criarChaveBackup") e guardada só nas Propriedades do script.
-- O banco guarda apenas a impressão digital (SHA-256) da chave, nunca a chave.
--   backup_ler      só leitura, uma página de 1000 linhas de uma das 9 tabelas do app, só do dono da chave
--   backup_marcar   grava a data do último backup (o mesmo campo que o app já usa)
--   backup_ping     consulta pequena para o Supabase não pausar o projeto (manterAtivo)
-- Sem a chave, as funções recusam. O app, o login e a verificação em duas etapas continuam iguais.
-- Rodar uma vez no Supabase: SQL Editor > New query > colar tudo > Run. Pode rodar de novo sem problema.
-- Não apaga nem altera nenhum dado do app.

begin;

create table if not exists public.backup_chave (
  id         smallint primary key default 1 check (id = 1),
  user_id    uuid not null references auth.users (id) on delete cascade,
  hash_chave text not null check (hash_chave ~ '^[0-9a-f]{64}$'),
  criado_em  timestamptz not null default now()
);
-- Ninguém lê nem grava esta tabela pela API (RLS ligada e sem política); só o SQL Editor e as funções abaixo.
alter table public.backup_chave enable row level security;
alter table public.backup_chave force row level security;
revoke all on public.backup_chave from anon, authenticated;

-- Dono da chave (ou nulo). Não pode ser chamada pela API.
create or replace function public.backup_usuario(chave text)
returns uuid
language plpgsql stable security definer
set search_path = ''
as $$
declare u uuid;
begin
  if chave is null or length(chave) < 40 then return null; end if;
  select b.user_id into u from public.backup_chave b
   where b.hash_chave = encode(sha256(convert_to(chave, 'UTF8')), 'hex');
  return u;
end $$;

create or replace function public.backup_ler(chave text, tabela text, inicio integer default 0)
returns jsonb
language plpgsql stable security definer
set search_path = '' set timezone = 'UTC'
as $$
declare
  u uuid := public.backup_usuario(chave);
  ordem text;
  r jsonb;
begin
  if u is null then raise exception 'Chave de backup recusada.' using errcode = '42501'; end if;
  ordem := case tabela
    when 'categorias' then 'id' when 'cartoes' then 'id' when 'contas_fixas' then 'id'
    when 'orcamentos' then 'categoria_id' when 'geracoes' then 'mes' when 'config' then 'user_id'
    when 'faturas_pagas' then 'id' when 'importacoes' then 'id' when 'lancamentos' then 'id' end;
  if ordem is null then raise exception 'Tabela não permitida no backup: %', tabela using errcode = '22023'; end if;
  if inicio is null or inicio < 0 then inicio := 0; end if;
  execute format(
    'select coalesce(jsonb_agg(to_jsonb(t) order by t.%1$I), ''[]''::jsonb)
       from (select * from public.%2$I where user_id = $1 order by %1$I limit 1000 offset $2) t', ordem, tabela)
    into r using u, inicio;
  return r;
end $$;

create or replace function public.backup_marcar(chave text, quando timestamptz)
returns integer
language plpgsql security definer
set search_path = ''
as $$
declare u uuid := public.backup_usuario(chave); n integer;
begin
  if u is null then raise exception 'Chave de backup recusada.' using errcode = '42501'; end if;
  update public.config set ultimo_backup_baixado = quando where user_id = u;
  get diagnostics n = row_count;
  return n;
end $$;

create or replace function public.backup_ping(chave text)
returns integer
language plpgsql stable security definer
set search_path = ''
as $$
declare u uuid := public.backup_usuario(chave);
begin
  if u is null then raise exception 'Chave de backup recusada.' using errcode = '42501'; end if;
  return (select count(*) from public.config where user_id = u);
end $$;

-- Quem pode chamar: só as 3 funções do backup, pela chave pública (anon). A backup_usuario fica fechada.
revoke all on function public.backup_usuario(text) from public, anon, authenticated;
revoke all on function public.backup_ler(text, text, integer) from public, anon, authenticated;
revoke all on function public.backup_marcar(text, timestamptz) from public, anon, authenticated;
revoke all on function public.backup_ping(text) from public, anon, authenticated;
grant execute on function public.backup_ler(text, text, integer) to anon;
grant execute on function public.backup_marcar(text, timestamptz) to anon;
grant execute on function public.backup_ping(text) to anon;

commit;

-- Conferência: a tabela existe, com RLS forçada, e as 3 funções abertas só para anon (a 4ª fechada)
select 'tabela backup_chave' as item, c.relrowsecurity as rls_ligada, c.relforcerowsecurity as rls_forcada, null as quem_pode_chamar
  from pg_class c where c.oid = 'public.backup_chave'::regclass
union all
select 'função ' || p.proname, null, null,
       coalesce((select string_agg(r.rolname, ', ' order by r.rolname) from pg_roles r
                  where r.rolname in ('anon', 'authenticated', 'public') and has_function_privilege(r.rolname, p.oid, 'execute')), 'ninguém')
  from pg_proc p where p.pronamespace = 'public'::regnamespace and p.proname like 'backup\_%'
order by 1;
