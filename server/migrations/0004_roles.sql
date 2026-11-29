-- Roles (launch session 2). Every account is a 'rider'; an 'admin' can create, list and revoke invites (/admin).
-- The role lives on Better Auth's "user" row but is not one of its fields: Better Auth never reads or writes it, so
-- no sign-in or profile update can change it. Only a migration or the D1 console does.
-- Agustín (agustin.lagoscharme@gmail.com, signed up in session 1) is the only admin.
ALTER TABLE "user" ADD COLUMN role TEXT NOT NULL DEFAULT 'rider' CHECK (role IN ('admin', 'rider'));
UPDATE "user" SET role = CASE WHEN lower(email) = 'agustin.lagoscharme@gmail.com' THEN 'admin' ELSE 'rider' END;
