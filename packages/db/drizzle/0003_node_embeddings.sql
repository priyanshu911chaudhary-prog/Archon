CREATE EXTENSION IF NOT EXISTS vector;
--> statement-breakpoint
CREATE TABLE "node_embeddings" (
	"repo_id" uuid NOT NULL,
	"node_id" uuid NOT NULL,
	"graph_persisted_at" timestamp with time zone NOT NULL,
	"content_hash" text NOT NULL,
	"input_hash" text NOT NULL,
	"model" text NOT NULL,
	"input_version" integer NOT NULL,
	"embedding" vector(768) NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "node_embeddings_pk" PRIMARY KEY("repo_id","node_id"),
	CONSTRAINT "node_embeddings_content_hash_check" CHECK ("content_hash" ~ '^[0-9a-f]{64}$'),
	CONSTRAINT "node_embeddings_input_hash_check" CHECK ("input_hash" ~ '^[0-9a-f]{64}$'),
	CONSTRAINT "node_embeddings_model_check" CHECK ("model" = 'gemini-embedding-001'),
	CONSTRAINT "node_embeddings_input_version_check" CHECK ("input_version" = 1),
	CONSTRAINT "node_embeddings_unit_norm_check" CHECK (("embedding" <#> "embedding") BETWEEN -1.001 AND -0.999)
);
--> statement-breakpoint
ALTER TABLE "node_embeddings" ADD CONSTRAINT "node_embeddings_repo_node_fk" FOREIGN KEY ("repo_id","node_id") REFERENCES "public"."nodes"("repo_id","id") ON DELETE cascade ON UPDATE no action;
