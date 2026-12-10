-- Nexus Transport PR V16: puente de recuperación desde Firebase.
-- BORRADOR para un proyecto Supabase exclusivo. No ejecutar en Nova ni en otro proyecto.
-- Conserva el formato state de V16; no constituye todavía el ERP relacional.
begin;
create table public.transport_workspace_state (
  owner_id uuid primary key references auth.users(id) on delete restrict default auth.uid(),
  state jsonb not null check (jsonb_typeof(state) = 'object'),
  revision bigint not null default 1 check (revision > 0),
  updated_at timestamptz not null default now()
);
alter table public.transport_workspace_state enable row level security;
revoke all on public.transport_workspace_state from anon, authenticated;
grant select, insert, update on public.transport_workspace_state to authenticated;
create policy transport_read_own on public.transport_workspace_state for select to authenticated
  using ((select auth.uid()) = owner_id);
create policy transport_insert_own on public.transport_workspace_state for insert to authenticated
  with check ((select auth.uid()) = owner_id);
create policy transport_update_own on public.transport_workspace_state for update to authenticated
  using ((select auth.uid()) = owner_id) with check ((select auth.uid()) = owner_id);
create function public.transport_state_revision()
returns trigger language plpgsql security invoker set search_path = '' as $$
begin
  new.revision := old.revision + 1;
  new.updated_at := now();
  return new;
end;
$$;
create trigger transport_state_revision before update on public.transport_workspace_state
for each row execute function public.transport_state_revision();
commit;

-- Cliente: recuperar state y revision; actualizar filtrando owner_id y revision previa.
-- Una actualización de cero filas significa conflicto o falta de permisos: no sobreescribir.
-- Importar respaldo JSON V16 solo tras verificar el dueño de la cuenta nueva.
-- No guardar contraseñas, tokens ni claves de Firebase en state.
-- Pruebas previas a producción: usuarios A/B aislados, anónimo bloqueado,
-- importación con conteo y totales, conflicto concurrente, recarga y recuperación.
