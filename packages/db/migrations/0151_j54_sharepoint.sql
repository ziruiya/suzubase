-- CORE-J5-4 (migration 0151): SharePoint joins the connector services
-- (same Graph drives model as OneDrive, addressed by drive id instead
-- of /me/drive); file watches gain the drive_id column a SharePoint
-- watch needs to name the site drive it polls (NULL keeps the J5-3
-- shape for OneDrive watches).
ALTER TABLE "connector_connections" DROP CONSTRAINT "connector_connections_service_check";
--> statement-breakpoint
ALTER TABLE "connector_connections" ADD CONSTRAINT "connector_connections_service_check" CHECK ("service" IN ('teams','outlook','onedrive','sharepoint'));
--> statement-breakpoint
ALTER TABLE "connector_file_watches" ADD COLUMN "drive_id" text;
