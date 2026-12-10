
create table public.transport_driver_assignments (
 owner_id uuid not null references auth.users(id) on delete restrict default auth.uid(),
 service_id text not null check (service_id ~ '^[A-Za-z0-9_-]{1,100}$'),
 driver_user_id uuid not null references auth.users(id) on delete restrict,
 service_number text not null check (length(service_number)<=100),
 origin text not null check (length(origin)<=500),
 destination text not null check (length(destination)<=500),
 service_date date not null,
 active boolean not null default true,
 updated_at timestamptz not null default now(),
 primary key(owner_id,service_id),
 check (owner_id<>driver_user_id)
);
create index transport_driver_assignment_user_idx on public.transport_driver_assignments(driver_user_id) where active;
alter table public.transport_driver_assignments enable row level security;
revoke all on public.transport_driver_assignments from public,anon,authenticated;
grant select,insert,update on public.transport_driver_assignments to authenticated;
create policy transport_assignment_read on public.transport_driver_assignments for select to authenticated using(owner_id=(select auth.uid()) or (active and driver_user_id=(select auth.uid())));
create policy transport_assignment_create on public.transport_driver_assignments for insert to authenticated with check(owner_id=(select auth.uid()));
create policy transport_assignment_update on public.transport_driver_assignments for update to authenticated using(owner_id=(select auth.uid())) with check(owner_id=(select auth.uid()));
create table public.transport_driver_events (
 event_id uuid primary key default gen_random_uuid(),
 owner_id uuid not null,
 service_id text not null,
 driver_user_id uuid not null default auth.uid() references auth.users(id) on delete restrict,
 status text not null check(status in ('En ruta','En sitio','En traslado','Completado','Ubicación')),
 latitude double precision check(latitude between -90 and 90),
 longitude double precision check(longitude between -180 and 180),
 accuracy_m double precision check(accuracy_m>=0 and accuracy_m<=100000),
 created_at timestamptz not null default now(),
 foreign key(owner_id,service_id) references public.transport_driver_assignments(owner_id,service_id) on delete restrict,
 check((latitude is null)=(longitude is null)),
 check(status<>'Ubicación' or latitude is not null)
);
create index transport_driver_events_order_idx on public.transport_driver_events(owner_id,service_id,created_at desc);
create index transport_driver_events_user_idx on public.transport_driver_events(driver_user_id,created_at desc);
alter table public.transport_driver_events enable row level security;
revoke all on public.transport_driver_events from public,anon,authenticated;
grant select on public.transport_driver_events to authenticated;
grant insert(owner_id,service_id,status,latitude,longitude,accuracy_m) on public.transport_driver_events to authenticated;
create policy transport_event_read on public.transport_driver_events for select to authenticated using(owner_id=(select auth.uid()) or (driver_user_id=(select auth.uid()) and exists(select 1 from public.transport_driver_assignments a where a.owner_id=transport_driver_events.owner_id and a.service_id=transport_driver_events.service_id and a.driver_user_id=(select auth.uid()) and a.active)));
create policy transport_event_create on public.transport_driver_events for insert to authenticated with check(driver_user_id=(select auth.uid()) and exists(select 1 from public.transport_driver_assignments a where a.owner_id=transport_driver_events.owner_id and a.service_id=transport_driver_events.service_id and a.driver_user_id=(select auth.uid()) and a.active));
