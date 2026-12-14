-- J4 X-O1 mail sharing, frozen count caps (brief sections 2.1 / 2.3,
-- rework P2-1). The service layer counts before inserting and answers
-- a stable error code; this trigger is the database-side backstop so
-- the caps (mail applications 5 / tenant, mail accounts 5 /
-- application, mail item definitions 20 / application) also hold
-- under concurrent inserts. The exception message is exactly the
-- service-side code, which the API maps back to the stable shape.
CREATE OR REPLACE FUNCTION "mail_limit_guard"() RETURNS trigger AS $$
DECLARE
  current_count integer;
  cap integer;
  code text;
BEGIN
  IF TG_TABLE_NAME = 'mail_applications' THEN
    cap := 5;
    code := 'mail_application_limit';
    PERFORM pg_advisory_xact_lock(hashtext('mail-limit:mail_applications:' || NEW.tenant_id::text));
    SELECT count(*) INTO current_count FROM "mail_applications" WHERE "tenant_id" = NEW.tenant_id;
  ELSIF TG_TABLE_NAME = 'mail_accounts' THEN
    cap := 5;
    code := 'mail_account_limit';
    PERFORM pg_advisory_xact_lock(hashtext('mail-limit:mail_accounts:' || NEW.tenant_id::text || ':' || NEW.application_id::text));
    SELECT count(*) INTO current_count FROM "mail_accounts"
      WHERE "tenant_id" = NEW.tenant_id AND "application_id" = NEW.application_id;
  ELSIF TG_TABLE_NAME = 'mail_item_defs' THEN
    cap := 20;
    code := 'mail_item_def_limit';
    PERFORM pg_advisory_xact_lock(hashtext('mail-limit:mail_item_defs:' || NEW.tenant_id::text || ':' || NEW.application_id::text));
    SELECT count(*) INTO current_count FROM "mail_item_defs"
      WHERE "tenant_id" = NEW.tenant_id AND "application_id" = NEW.application_id;
  ELSE
    RETURN NEW;
  END IF;
  IF current_count >= cap THEN
    RAISE EXCEPTION '%', code;
  END IF;
  RETURN NEW;
END;
$$ LANGUAGE plpgsql;
--> statement-breakpoint
CREATE TRIGGER "mail_applications_limit" BEFORE INSERT ON "mail_applications"
  FOR EACH ROW EXECUTE FUNCTION "mail_limit_guard"();
--> statement-breakpoint
CREATE TRIGGER "mail_accounts_limit" BEFORE INSERT ON "mail_accounts"
  FOR EACH ROW EXECUTE FUNCTION "mail_limit_guard"();
--> statement-breakpoint
CREATE TRIGGER "mail_item_defs_limit" BEFORE INSERT ON "mail_item_defs"
  FOR EACH ROW EXECUTE FUNCTION "mail_limit_guard"();
