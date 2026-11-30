-- The admin's rodillo-data import (launch session 7, server/API.md "Import"). import_print is the fingerprint of the
-- ride file as the import last sent it (SHA-256 of the file's text, hex), so running the import again sends only the
-- rides whose file changed. A save from the app (POST /api/rides/save) sets it back to NULL: that ride is no longer
-- the import's copy, and the next import sends it again. No new table: the rows go with the rider (deleteRider()).
ALTER TABLE rides ADD COLUMN import_print TEXT;
