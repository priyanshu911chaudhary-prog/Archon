CREATE TABLE "embedding_leases" (
	"repo_id" uuid PRIMARY KEY NOT NULL,
	"token" uuid NOT NULL,
	"lease_until" timestamp with time zone NOT NULL
);
--> statement-breakpoint
ALTER TABLE "embedding_leases" ADD CONSTRAINT "embedding_leases_repo_id_repositories_id_fk" FOREIGN KEY ("repo_id") REFERENCES "public"."repositories"("id") ON DELETE cascade ON UPDATE no action;
