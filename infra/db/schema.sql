-- Schema for cse356_discord database
-- PostgreSQL 16 on db machine (10.0.3.35)

SET statement_timeout = 0;
SET lock_timeout = 0;
SET client_encoding = 'UTF8';
SET standard_conforming_strings = on;
SELECT pg_catalog.set_config('search_path', '', false);
SET check_function_bodies = false;
SET xmloption = content;
SET client_min_messages = warning;
SET row_security = off;

-- Extensions
CREATE EXTENSION IF NOT EXISTS btree_gin WITH SCHEMA public;
CREATE EXTENSION IF NOT EXISTS pg_trgm WITH SCHEMA public;

-- Types
CREATE TYPE public.community_role AS ENUM ('owner', 'admin', 'member');

SET default_tablespace = '';
SET default_table_access_method = heap;

-- ────────────────────────────────────────
-- Tables
-- ────────────────────────────────────────

CREATE TABLE public."user" (
    id text NOT NULL,
    name text NOT NULL,
    email text NOT NULL,
    email_verified boolean DEFAULT false NOT NULL,
    image text,
    created_at timestamp without time zone DEFAULT now() NOT NULL,
    updated_at timestamp without time zone DEFAULT now() NOT NULL,
    username text,
    display_username text
);

CREATE TABLE public.account (
    id text NOT NULL,
    account_id text NOT NULL,
    provider_id text NOT NULL,
    user_id text NOT NULL,
    access_token text,
    refresh_token text,
    id_token text,
    access_token_expires_at timestamp without time zone,
    refresh_token_expires_at timestamp without time zone,
    scope text,
    password text,
    created_at timestamp without time zone DEFAULT now() NOT NULL,
    updated_at timestamp without time zone NOT NULL
);

CREATE TABLE public.session (
    id text NOT NULL,
    expires_at timestamp without time zone NOT NULL,
    token text NOT NULL,
    created_at timestamp without time zone DEFAULT now() NOT NULL,
    updated_at timestamp without time zone NOT NULL,
    ip_address text,
    user_agent text,
    user_id text NOT NULL
);

CREATE TABLE public.verification (
    id text NOT NULL,
    identifier text NOT NULL,
    value text NOT NULL,
    expires_at timestamp without time zone NOT NULL,
    created_at timestamp without time zone DEFAULT now() NOT NULL,
    updated_at timestamp without time zone DEFAULT now() NOT NULL
);

CREATE TABLE public.profile (
    user_id text NOT NULL,
    avatar_url text,
    is_away boolean DEFAULT false NOT NULL,
    away_message text,
    updated_at timestamp without time zone DEFAULT now() NOT NULL
);

CREATE TABLE public.community (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    name text NOT NULL,
    owner_id text NOT NULL,
    created_at timestamp without time zone DEFAULT now() NOT NULL
);

CREATE TABLE public.community_member (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    community_id uuid NOT NULL,
    user_id text NOT NULL,
    role public.community_role DEFAULT 'member'::public.community_role NOT NULL,
    joined_at timestamp without time zone DEFAULT now() NOT NULL
);

CREATE TABLE public.channel (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    community_id uuid NOT NULL,
    name text NOT NULL,
    is_private boolean DEFAULT false NOT NULL,
    created_at timestamp without time zone DEFAULT now() NOT NULL
);

CREATE TABLE public.channel_member (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    channel_id uuid NOT NULL,
    user_id text NOT NULL,
    joined_at timestamp without time zone DEFAULT now() NOT NULL
);

CREATE TABLE public.message (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    author_id text NOT NULL,
    channel_id uuid,
    conversation_id uuid,
    content text DEFAULT ''::text NOT NULL,
    search_vector tsvector,
    created_at timestamp without time zone DEFAULT now() NOT NULL,
    updated_at timestamp without time zone DEFAULT now() NOT NULL
)
WITH (autovacuum_vacuum_scale_factor='0.2', autovacuum_analyze_scale_factor='0.2');

CREATE TABLE public.message_attachment (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    message_id uuid NOT NULL,
    file_key text NOT NULL,
    file_name text NOT NULL,
    content_type text NOT NULL,
    file_size integer NOT NULL,
    created_at timestamp without time zone DEFAULT now() NOT NULL
);

CREATE TABLE public.conversation (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    name text,
    is_group boolean DEFAULT false NOT NULL,
    created_at timestamp without time zone DEFAULT now() NOT NULL
);

CREATE TABLE public.conversation_participant (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    conversation_id uuid NOT NULL,
    user_id text NOT NULL,
    joined_at timestamp without time zone DEFAULT now() NOT NULL
);

CREATE TABLE public.read_state_channel (
    user_id text NOT NULL,
    channel_id uuid NOT NULL,
    last_read_message_id uuid,
    last_read_at timestamp without time zone DEFAULT now() NOT NULL,
    last_read_message_created_at timestamp without time zone
)
WITH (autovacuum_vacuum_scale_factor='0.2', autovacuum_analyze_scale_factor='0.2');

CREATE TABLE public.read_state_conversation (
    user_id text NOT NULL,
    conversation_id uuid NOT NULL,
    last_read_message_id uuid,
    last_read_at timestamp without time zone DEFAULT now() NOT NULL,
    last_read_message_created_at timestamp without time zone
);

CREATE UNLOGGED TABLE public.user_presence (
    user_id text NOT NULL,
    connection_count integer DEFAULT 0 NOT NULL,
    active_count integer DEFAULT 0 NOT NULL,
    is_away boolean DEFAULT false NOT NULL,
    away_message text,
    last_disconnected_at timestamp without time zone
)
WITH (autovacuum_vacuum_scale_factor='0.2', autovacuum_analyze_scale_factor='0.2');

CREATE TABLE public.upload (
    id text NOT NULL,
    content_type text NOT NULL,
    data bytea NOT NULL,
    created_at timestamp without time zone DEFAULT now() NOT NULL
);

-- ────────────────────────────────────────
-- Primary keys
-- ────────────────────────────────────────

ALTER TABLE ONLY public."user"                   ADD CONSTRAINT user_pkey PRIMARY KEY (id);
ALTER TABLE ONLY public.account                  ADD CONSTRAINT account_pkey PRIMARY KEY (id);
ALTER TABLE ONLY public.session                  ADD CONSTRAINT session_pkey PRIMARY KEY (id);
ALTER TABLE ONLY public.verification             ADD CONSTRAINT verification_pkey PRIMARY KEY (id);
ALTER TABLE ONLY public.profile                  ADD CONSTRAINT profile_pkey PRIMARY KEY (user_id);
ALTER TABLE ONLY public.community                ADD CONSTRAINT community_pkey PRIMARY KEY (id);
ALTER TABLE ONLY public.community_member         ADD CONSTRAINT community_member_pkey PRIMARY KEY (id);
ALTER TABLE ONLY public.channel                  ADD CONSTRAINT channel_pkey PRIMARY KEY (id);
ALTER TABLE ONLY public.channel_member           ADD CONSTRAINT channel_member_pkey PRIMARY KEY (id);
ALTER TABLE ONLY public.message                  ADD CONSTRAINT message_pkey PRIMARY KEY (id);
ALTER TABLE ONLY public.message_attachment       ADD CONSTRAINT message_attachment_pkey PRIMARY KEY (id);
ALTER TABLE ONLY public.conversation             ADD CONSTRAINT conversation_pkey PRIMARY KEY (id);
ALTER TABLE ONLY public.conversation_participant ADD CONSTRAINT conversation_participant_pkey PRIMARY KEY (id);
ALTER TABLE ONLY public.user_presence            ADD CONSTRAINT user_presence_pkey PRIMARY KEY (user_id);
ALTER TABLE ONLY public.upload                   ADD CONSTRAINT upload_pkey PRIMARY KEY (id);

-- ────────────────────────────────────────
-- Unique constraints
-- ────────────────────────────────────────

ALTER TABLE ONLY public."user"    ADD CONSTRAINT user_email_unique UNIQUE (email);
ALTER TABLE ONLY public."user"    ADD CONSTRAINT user_username_unique UNIQUE (username);
ALTER TABLE ONLY public.session   ADD CONSTRAINT session_token_unique UNIQUE (token);

CREATE UNIQUE INDEX channel_member_unique_idx           ON public.channel_member USING btree (channel_id, user_id);
CREATE UNIQUE INDEX community_member_unique_idx         ON public.community_member USING btree (community_id, user_id);
CREATE UNIQUE INDEX conversation_participant_unique_idx ON public.conversation_participant USING btree (conversation_id, user_id);
CREATE UNIQUE INDEX read_state_channel_pk               ON public.read_state_channel USING btree (user_id, channel_id);
CREATE UNIQUE INDEX read_state_conversation_pk          ON public.read_state_conversation USING btree (user_id, conversation_id);

-- ────────────────────────────────────────
-- B-tree indexes (from original schema)
-- ────────────────────────────────────────

CREATE INDEX "account_userId_idx"                        ON public.account USING btree (user_id);
CREATE INDEX "channel_communityId_idx"                   ON public.channel USING btree (community_id);
CREATE INDEX "channel_communityId_name_idx"              ON public.channel USING btree (community_id, name);
CREATE INDEX "channel_member_userId_idx"                 ON public.channel_member USING btree (user_id);
CREATE INDEX "community_member_communityId_joinedAt_idx" ON public.community_member USING btree (community_id, joined_at);
CREATE INDEX "community_member_userId_idx"               ON public.community_member USING btree (user_id);
CREATE INDEX "community_ownerId_idx"                     ON public.community USING btree (owner_id);
CREATE INDEX "conversation_isGroup_idx"                  ON public.conversation USING btree (is_group);
CREATE INDEX "conversation_participant_userId_idx"       ON public.conversation_participant USING btree (user_id);
CREATE INDEX "message_attachment_fileKey_idx"            ON public.message_attachment USING btree (file_key);
CREATE INDEX "message_attachment_messageId_idx"          ON public.message_attachment USING btree (message_id);
CREATE INDEX "message_authorId_idx"                      ON public.message USING btree (author_id);
CREATE INDEX message_channel_created_idx                 ON public.message USING btree (channel_id, created_at);
CREATE INDEX message_conversation_created_idx            ON public.message USING btree (conversation_id, created_at);
CREATE INDEX "read_state_channel_channelId_idx"          ON public.read_state_channel USING btree (channel_id);
CREATE INDEX "read_state_conversation_conversationId_idx" ON public.read_state_conversation USING btree (conversation_id);
CREATE INDEX "session_userId_idx"                        ON public.session USING btree (user_id);
CREATE INDEX verification_identifier_idx                 ON public.verification USING btree (identifier);

-- ────────────────────────────────────────
-- Hash indexes (O(1) equality lookups on FK columns)
-- ────────────────────────────────────────

CREATE INDEX idx_session_user_hash      ON public.session USING hash (user_id);
CREATE INDEX idx_cm_user_hash           ON public.community_member USING hash (user_id);
CREATE INDEX idx_cm_community_hash      ON public.community_member USING hash (community_id);
CREATE INDEX idx_channel_community_hash ON public.channel USING hash (community_id);
CREATE INDEX idx_chm_user_hash          ON public.channel_member USING hash (user_id);
CREATE INDEX idx_chm_channel_hash       ON public.channel_member USING hash (channel_id);
CREATE INDEX idx_msg_author_hash        ON public.message USING hash (author_id);

-- ────────────────────────────────────────
-- Cursor-based pagination indexes
-- ────────────────────────────────────────

CREATE INDEX idx_msg_channel_id_desc      ON public.message USING btree (channel_id, id DESC);
CREATE INDEX idx_msg_conversation_id_desc ON public.message USING btree (conversation_id, id DESC);

-- ────────────────────────────────────────
-- Search indexes
-- ────────────────────────────────────────

CREATE INDEX idx_community_name      ON public.community USING btree (name);
CREATE INDEX idx_msg_content_trgm    ON public.message USING gin (content public.gin_trgm_ops);
CREATE INDEX idx_user_name_trgm      ON public."user" USING gin (name public.gin_trgm_ops);
CREATE INDEX idx_user_username_trgm  ON public."user" USING gin (username public.gin_trgm_ops);
CREATE INDEX message_search_idx      ON public.message USING gin (search_vector);

-- ────────────────────────────────────────
-- Foreign keys (all ON DELETE CASCADE)
-- ────────────────────────────────────────

ALTER TABLE ONLY public.account                  ADD CONSTRAINT account_user_id_user_id_fk FOREIGN KEY (user_id) REFERENCES public."user"(id) ON DELETE CASCADE;
ALTER TABLE ONLY public.channel                  ADD CONSTRAINT channel_community_id_community_id_fk FOREIGN KEY (community_id) REFERENCES public.community(id) ON DELETE CASCADE;
ALTER TABLE ONLY public.channel_member           ADD CONSTRAINT channel_member_channel_id_channel_id_fk FOREIGN KEY (channel_id) REFERENCES public.channel(id) ON DELETE CASCADE;
ALTER TABLE ONLY public.channel_member           ADD CONSTRAINT channel_member_user_id_user_id_fk FOREIGN KEY (user_id) REFERENCES public."user"(id) ON DELETE CASCADE;
ALTER TABLE ONLY public.community                ADD CONSTRAINT community_owner_id_user_id_fk FOREIGN KEY (owner_id) REFERENCES public."user"(id) ON DELETE CASCADE;
ALTER TABLE ONLY public.community_member         ADD CONSTRAINT community_member_community_id_community_id_fk FOREIGN KEY (community_id) REFERENCES public.community(id) ON DELETE CASCADE;
ALTER TABLE ONLY public.community_member         ADD CONSTRAINT community_member_user_id_user_id_fk FOREIGN KEY (user_id) REFERENCES public."user"(id) ON DELETE CASCADE;
ALTER TABLE ONLY public.conversation_participant ADD CONSTRAINT conversation_participant_conversation_id_conversation_id_fk FOREIGN KEY (conversation_id) REFERENCES public.conversation(id) ON DELETE CASCADE;
ALTER TABLE ONLY public.conversation_participant ADD CONSTRAINT conversation_participant_user_id_user_id_fk FOREIGN KEY (user_id) REFERENCES public."user"(id) ON DELETE CASCADE;
ALTER TABLE ONLY public.message                  ADD CONSTRAINT message_author_id_user_id_fk FOREIGN KEY (author_id) REFERENCES public."user"(id) ON DELETE CASCADE;
ALTER TABLE ONLY public.message                  ADD CONSTRAINT message_channel_id_channel_id_fk FOREIGN KEY (channel_id) REFERENCES public.channel(id) ON DELETE CASCADE;
ALTER TABLE ONLY public.message                  ADD CONSTRAINT message_conversation_id_conversation_id_fk FOREIGN KEY (conversation_id) REFERENCES public.conversation(id) ON DELETE CASCADE;
ALTER TABLE ONLY public.message_attachment       ADD CONSTRAINT message_attachment_message_id_message_id_fk FOREIGN KEY (message_id) REFERENCES public.message(id) ON DELETE CASCADE;
ALTER TABLE ONLY public.profile                  ADD CONSTRAINT profile_user_id_user_id_fk FOREIGN KEY (user_id) REFERENCES public."user"(id) ON DELETE CASCADE;
ALTER TABLE ONLY public.read_state_channel       ADD CONSTRAINT read_state_channel_channel_id_channel_id_fk FOREIGN KEY (channel_id) REFERENCES public.channel(id) ON DELETE CASCADE;
ALTER TABLE ONLY public.read_state_channel       ADD CONSTRAINT read_state_channel_last_read_message_id_message_id_fk FOREIGN KEY (last_read_message_id) REFERENCES public.message(id) ON DELETE SET NULL;
ALTER TABLE ONLY public.read_state_channel       ADD CONSTRAINT read_state_channel_user_id_user_id_fk FOREIGN KEY (user_id) REFERENCES public."user"(id) ON DELETE CASCADE;
ALTER TABLE ONLY public.read_state_conversation  ADD CONSTRAINT read_state_conversation_conversation_id_conversation_id_fk FOREIGN KEY (conversation_id) REFERENCES public.conversation(id) ON DELETE CASCADE;
ALTER TABLE ONLY public.read_state_conversation  ADD CONSTRAINT read_state_conversation_last_read_message_id_message_id_fk FOREIGN KEY (last_read_message_id) REFERENCES public.message(id) ON DELETE SET NULL;
ALTER TABLE ONLY public.read_state_conversation  ADD CONSTRAINT read_state_conversation_user_id_user_id_fk FOREIGN KEY (user_id) REFERENCES public."user"(id) ON DELETE CASCADE;
ALTER TABLE ONLY public.session                  ADD CONSTRAINT session_user_id_user_id_fk FOREIGN KEY (user_id) REFERENCES public."user"(id) ON DELETE CASCADE;
ALTER TABLE ONLY public.user_presence            ADD CONSTRAINT user_presence_user_id_user_id_fk FOREIGN KEY (user_id) REFERENCES public."user"(id) ON DELETE CASCADE;

-- ────────────────────────────────────────
-- Grants for discord user
-- ────────────────────────────────────────

GRANT ALL ON SCHEMA public TO discord;
GRANT ALL ON ALL TABLES IN SCHEMA public TO discord;
GRANT ALL ON ALL SEQUENCES IN SCHEMA public TO discord;
ALTER DEFAULT PRIVILEGES FOR ROLE postgres IN SCHEMA public GRANT ALL ON TABLES TO discord;
ALTER DEFAULT PRIVILEGES FOR ROLE postgres IN SCHEMA public GRANT ALL ON SEQUENCES TO discord;
