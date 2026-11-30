-- Riders (launch session 6): the admin can pause a rider (src/riders.js). "pausedAt" is Unix ms, NULL = active. It is a
-- Better Auth additional field (src/auth.js, input: false), so it comes back with every session check at no extra query
-- and no sign-in or profile update can change it; only the admin endpoints and the D1 console do.
ALTER TABLE "user" ADD COLUMN "pausedAt" integer;
