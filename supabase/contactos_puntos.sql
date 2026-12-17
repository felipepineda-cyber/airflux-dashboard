-- ============================================================
-- SenFePin · Contactos por punto (persona a cargo de cada estación)
-- Ejecutar UNA vez en Supabase (proyecto SenFePin) → SQL Editor → Run.
-- Requiere haber ejecutado antes setup.sql (tabla estaciones) y
-- proteger_configuracion.sql (función es_admin).
--
-- Guarda el nombre y el WhatsApp de las personas de cada punto. Cuando una
-- estación pasa a "caída confirmada", el vigilante agrega al aviso de los
-- administradores un enlace por persona que abre WhatsApp con un mensaje
-- ya escrito para ella; un administrador lo revisa y lo envía desde su número.
-- Estos datos son privados: solo los administradores los leen y editan.
-- ============================================================

-- Un punto puede tener varias personas (por ejemplo, dos en Curacaví).
create table if not exists public.contactos_puntos (
  id         bigint generated always as identity primary key,
  sitio_n    int not null references public.estaciones(sitio_n) on delete cascade,
  nombre     text not null default '',
  telefono   text not null default '',          -- ej. +56912345678
  activo     boolean not null default true,     -- incluir su enlace en los avisos de caída
  updated_at timestamptz default now()
);
create index if not exists contactos_puntos_sitio on public.contactos_puntos (sitio_n);

alter table public.contactos_puntos enable row level security;

-- El público no ve ni escribe nada; los administradores con sesión, todo.
-- (El vigilante usa la clave de servidor y no necesita políticas.)
revoke all on public.contactos_puntos from anon;
grant select, insert, update, delete on public.contactos_puntos to authenticated;

drop policy if exists "contactos_puntos_admin" on public.contactos_puntos;
create policy "contactos_puntos_admin" on public.contactos_puntos
  for all to authenticated
  using (public.es_admin())
  with check (public.es_admin());

-- Texto del mensaje (editable desde la página). Vacío = texto por defecto.
alter table public.config_alertas add column if not exists plantilla_contacto text not null default '';

notify pgrst, 'reload schema';

-- Comprobación: debe mostrar solo "contactos_puntos_admin"
select policyname, cmd, roles from pg_policies where schemaname = 'public' and tablename = 'contactos_puntos';
