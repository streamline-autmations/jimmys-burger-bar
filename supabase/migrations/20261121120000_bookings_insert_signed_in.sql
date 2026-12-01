-- A browser signed in to /admin sends the staff session on every request, so the
-- public booking form ran as "authenticated" and the anon-only insert policy
-- refused it ("new row violates row-level security policy"). Anyone can already
-- book as anon, so allowing signed-in users adds no access.
alter policy "public can insert bookings" on public.bookings to anon, authenticated;
