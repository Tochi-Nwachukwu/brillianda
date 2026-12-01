CREATE TABLE "parent_join_links" (
	"id" uuid PRIMARY KEY NOT NULL,
	"school_id" uuid NOT NULL,
	"student_id" uuid NOT NULL,
	"token_hash" text NOT NULL,
	"expires_at" timestamp with time zone NOT NULL,
	"used_at" timestamp with time zone,
	"used_by" uuid,
	"revoked_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	"created_by" uuid,
	"updated_by" uuid,
	CONSTRAINT "parent_join_links_tokenHash_unique" UNIQUE("token_hash"),
	CONSTRAINT "parent_join_links_school_id_id_key" UNIQUE("school_id","id")
);
--> statement-breakpoint
ALTER TABLE "parent_join_links" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "parent_join_links" ADD CONSTRAINT "parent_join_links_school_id_schools_id_fk" FOREIGN KEY ("school_id") REFERENCES "public"."schools"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "parent_join_links" ADD CONSTRAINT "parent_join_links_used_by_users_id_fk" FOREIGN KEY ("used_by") REFERENCES "public"."users"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "parent_join_links" ADD CONSTRAINT "parent_join_links_student_fk" FOREIGN KEY ("school_id","student_id") REFERENCES "public"."students"("school_id","id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "parent_join_links_one_open_idx" ON "parent_join_links" USING btree ("school_id","student_id") WHERE "parent_join_links"."used_at" IS NULL AND "parent_join_links"."revoked_at" IS NULL;--> statement-breakpoint
CREATE POLICY "school_isolation" ON "parent_join_links" AS PERMISSIVE FOR ALL TO "brillianda_app" USING ("parent_join_links"."school_id" = app_current_school_id()) WITH CHECK ("parent_join_links"."school_id" = app_current_school_id());--> statement-breakpoint
CREATE POLICY "backup_read" ON "parent_join_links" AS PERMISSIVE FOR SELECT TO public USING (current_user = 'brillianda_backup');