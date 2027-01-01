import type { SqliteMigration } from "./database";

/**
 * Unified AgentRecall 2.0 SQLite v1 schema.
 *
 * Includes all 48 active tables/views migrated from PostgreSQL migrations 1–65 (excluding
 * retired Workflow, OpenViking, and Studio chat-room tables), plus FTS5 `trigram` external-
 * content indexes for sessions, session turns, and memory cards with trigger synchronization.
 *
 * Conventions:
 * - Booleans are stored as INTEGER (0 / 1).
 * - Timestamps are stored as UTC epoch milliseconds (INTEGER).
 * - JSON payloads and string arrays are stored as TEXT.
 */
export const SQLITE_MIGRATIONS: readonly SqliteMigration[] = [
  {
    version: 1,
    name: "create unified AgentRecall SQLite schema",
    statements: [
      `
        CREATE TABLE environments (
          id TEXT PRIMARY KEY,
          kind TEXT NOT NULL,
          label TEXT NOT NULL,
          wsl_distribution TEXT,
          host_alias TEXT,
          host TEXT,
          "user" TEXT,
          port INTEGER,
          auth_mode TEXT NOT NULL,
          identity_file TEXT,
          enabled INTEGER NOT NULL DEFAULT 1,
          sync_state TEXT NOT NULL DEFAULT 'idle',
          last_synced_at INTEGER,
          last_error TEXT,
          created_at INTEGER NOT NULL,
          updated_at INTEGER NOT NULL
        );

        INSERT OR IGNORE INTO environments (
          id, kind, label, wsl_distribution, host_alias, host, "user", port,
          auth_mode, identity_file, enabled, sync_state, last_synced_at, last_error,
          created_at, updated_at
        )
        VALUES (
          'local', 'local', 'Local', NULL, NULL, NULL, NULL, NULL,
          'none', NULL, 1, 'idle', NULL, NULL,
          CAST(strftime('%s', 'now') AS INTEGER) * 1000,
          CAST(strftime('%s', 'now') AS INTEGER) * 1000
        );

        CREATE TABLE team_session_snapshots (
          cache_key TEXT PRIMARY KEY,
          repository TEXT NOT NULL,
          asset_id INTEGER NOT NULL,
          digest TEXT NOT NULL,
          metadata TEXT NOT NULL,
          source TEXT NOT NULL
        );

        CREATE TABLE team_session_catalog (
          scope_key TEXT NOT NULL,
          asset_id INTEGER NOT NULL,
          cache_key TEXT NOT NULL,
          item TEXT NOT NULL,
          PRIMARY KEY (scope_key, asset_id)
        );

        CREATE INDEX team_session_catalog_cache_idx
          ON team_session_catalog (cache_key);

        CREATE TABLE team_session_drafts (
          scope_key TEXT NOT NULL,
          asset_id INTEGER NOT NULL CHECK (asset_id < 0),
          packet BLOB NOT NULL,
          item TEXT NOT NULL,
          published TEXT,
          PRIMARY KEY (scope_key, asset_id)
        );

        CREATE TABLE sessions (
          session_key TEXT PRIMARY KEY,
          raw_id TEXT NOT NULL,
          source TEXT NOT NULL,
          environment_id TEXT NOT NULL REFERENCES environments(id),
          storage_environment_id TEXT NOT NULL DEFAULT 'local',
          project_path TEXT NOT NULL,
          file_path TEXT NOT NULL,
          original_title TEXT NOT NULL,
          first_question TEXT NOT NULL,
          started_at INTEGER NOT NULL,
          file_mtime_ms REAL NOT NULL,
          file_size INTEGER NOT NULL,
          content_indexed_mtime_ms REAL NOT NULL DEFAULT 0,
          content_indexed_size INTEGER NOT NULL DEFAULT 0,
          source_available INTEGER NOT NULL DEFAULT 1,
          pr_url TEXT,
          pr_number INTEGER,
          custom_title TEXT,
          favorited INTEGER NOT NULL DEFAULT 0,
          pinned INTEGER NOT NULL DEFAULT 0,
          hidden INTEGER NOT NULL DEFAULT 0,
          last_opened_at INTEGER,
          last_resumed_at INTEGER,
          message_count INTEGER NOT NULL DEFAULT 0,
          turn_count INTEGER NOT NULL DEFAULT 0,
          input_tokens INTEGER NOT NULL DEFAULT 0,
          output_tokens INTEGER NOT NULL DEFAULT 0,
          cached_input_tokens INTEGER NOT NULL DEFAULT 0,
          cache_creation_input_tokens INTEGER NOT NULL DEFAULT 0,
          reasoning_output_tokens INTEGER NOT NULL DEFAULT 0,
          total_tokens INTEGER NOT NULL DEFAULT 0,
          indexed_at INTEGER NOT NULL,
          is_subagent INTEGER NOT NULL DEFAULT 0,
          parent_session_id TEXT,
          ai_summary TEXT,
          ai_summary_model TEXT,
          ai_summary_at INTEGER,
          ai_summary_basis REAL,
          codex_history_mode TEXT,
          codex_tool_call_state TEXT,
          team_snapshot_key TEXT REFERENCES team_session_snapshots(cache_key) ON DELETE CASCADE
        );

        CREATE VIEW local_sessions AS
          SELECT * FROM sessions WHERE team_snapshot_key IS NULL;

        CREATE INDEX sessions_visibility_idx
          ON sessions (hidden, favorited, pinned);
        CREATE INDEX sessions_source_idx
          ON sessions (source);
        CREATE INDEX sessions_project_idx
          ON sessions (project_path);
        CREATE INDEX sessions_environment_source_idx
          ON sessions (environment_id, source);
        CREATE INDEX sessions_team_snapshot_idx
          ON sessions (team_snapshot_key)
          WHERE team_snapshot_key IS NOT NULL;

        CREATE TABLE session_raw_events (
          session_key TEXT NOT NULL REFERENCES sessions(session_key) ON DELETE CASCADE,
          event_index INTEGER NOT NULL,
          event_id TEXT,
          kind TEXT NOT NULL,
          role TEXT,
          occurred_at INTEGER,
          payload TEXT NOT NULL,
          index_fingerprint TEXT,
          PRIMARY KEY (session_key, event_index)
        );

        CREATE TABLE session_message_events (
          session_key TEXT NOT NULL REFERENCES sessions(session_key) ON DELETE CASCADE,
          message_index INTEGER NOT NULL,
          occurred_at INTEGER NOT NULL,
          PRIMARY KEY (session_key, message_index)
        );

        CREATE INDEX session_message_events_time_idx
          ON session_message_events (occurred_at);

        CREATE TABLE session_turns (
          id TEXT PRIMARY KEY,
          session_key TEXT NOT NULL REFERENCES sessions(session_key) ON DELETE CASCADE,
          turn_index INTEGER NOT NULL,
          source_message_index INTEGER,
          synthetic INTEGER NOT NULL DEFAULT 0,
          status TEXT NOT NULL DEFAULT 'completed',
          source_turn_id TEXT,
          started_at INTEGER,
          ended_at INTEGER,
          duration_ms INTEGER,
          time_to_first_token_ms INTEGER,
          abort_reason TEXT,
          user_text TEXT NOT NULL DEFAULT '',
          assistant_text TEXT NOT NULL DEFAULT '',
          tool_text TEXT NOT NULL DEFAULT '',
          search_text TEXT NOT NULL DEFAULT '',
          input_tokens INTEGER NOT NULL DEFAULT 0,
          output_tokens INTEGER NOT NULL DEFAULT 0,
          cached_input_tokens INTEGER NOT NULL DEFAULT 0,
          cache_creation_input_tokens INTEGER NOT NULL DEFAULT 0,
          reasoning_output_tokens INTEGER NOT NULL DEFAULT 0,
          total_tokens INTEGER NOT NULL DEFAULT 0,
          error_count INTEGER NOT NULL DEFAULT 0,
          tool_names TEXT NOT NULL DEFAULT '[]',
          derivation_version INTEGER NOT NULL,
          index_fingerprint TEXT,
          UNIQUE (session_key, turn_index)
        );

        CREATE INDEX session_turns_session_idx
          ON session_turns (session_key, turn_index);
        CREATE INDEX session_turns_started_idx
          ON session_turns (started_at DESC);
        CREATE INDEX session_turns_source_turn_idx
          ON session_turns (session_key, source_turn_id)
          WHERE source_turn_id IS NOT NULL;

        CREATE TABLE turn_messages (
          turn_id TEXT NOT NULL REFERENCES session_turns(id) ON DELETE CASCADE,
          message_index INTEGER NOT NULL,
          source_message_index INTEGER,
          role TEXT NOT NULL,
          content TEXT NOT NULL,
          occurred_at INTEGER,
          metadata TEXT NOT NULL DEFAULT '{}',
          PRIMARY KEY (turn_id, message_index)
        );

        CREATE INDEX turn_messages_source_idx
          ON turn_messages (turn_id, source_message_index);

        CREATE TABLE trace_spans (
          id TEXT PRIMARY KEY,
          turn_id TEXT NOT NULL REFERENCES session_turns(id) ON DELETE CASCADE,
          parent_span_id TEXT REFERENCES trace_spans(id) ON DELETE CASCADE,
          span_index INTEGER NOT NULL,
          kind TEXT NOT NULL,
          name TEXT NOT NULL,
          status TEXT NOT NULL DEFAULT 'completed',
          started_at INTEGER,
          ended_at INTEGER,
          call_id TEXT,
          input TEXT,
          output TEXT,
          error TEXT,
          attributes TEXT NOT NULL DEFAULT '{}',
          UNIQUE (turn_id, span_index)
        );

        CREATE INDEX trace_spans_parent_idx
          ON trace_spans (parent_span_id, span_index);
        CREATE INDEX trace_spans_turn_idx
          ON trace_spans (turn_id, span_index);

        CREATE TABLE token_events (
          session_key TEXT NOT NULL REFERENCES sessions(session_key) ON DELETE CASCADE,
          dedupe_key TEXT NOT NULL,
          occurred_at INTEGER NOT NULL,
          input_tokens INTEGER NOT NULL DEFAULT 0,
          output_tokens INTEGER NOT NULL DEFAULT 0,
          cached_input_tokens INTEGER NOT NULL DEFAULT 0,
          cache_creation_input_tokens INTEGER NOT NULL DEFAULT 0,
          reasoning_output_tokens INTEGER NOT NULL DEFAULT 0,
          total_tokens INTEGER NOT NULL DEFAULT 0,
          source_turn_id TEXT,
          PRIMARY KEY (session_key, dedupe_key)
        );

        CREATE INDEX token_events_time_idx
          ON token_events (occurred_at);
        CREATE INDEX token_events_dedupe_idx
          ON token_events (dedupe_key, total_tokens DESC, occurred_at);

        CREATE TABLE tags (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          name TEXT NOT NULL UNIQUE
        );

        CREATE TABLE session_tags (
          session_key TEXT NOT NULL REFERENCES sessions(session_key) ON DELETE CASCADE,
          tag_id INTEGER NOT NULL REFERENCES tags(id) ON DELETE CASCADE,
          PRIMARY KEY (session_key, tag_id)
        );

        CREATE TABLE session_attachments (
          session_key TEXT NOT NULL REFERENCES sessions(session_key) ON DELETE CASCADE,
          attachment_id TEXT NOT NULL,
          message_index INTEGER NOT NULL,
          file_name TEXT NOT NULL,
          mime_type TEXT NOT NULL,
          preview_kind TEXT NOT NULL,
          status TEXT NOT NULL,
          size_bytes INTEGER,
          cache_path TEXT,
          PRIMARY KEY (session_key, attachment_id)
        );

        CREATE INDEX session_attachments_message_idx
          ON session_attachments (session_key, message_index);

        CREATE TABLE skill_usage_sources (
          source_path TEXT PRIMARY KEY,
          agent TEXT NOT NULL,
          kind TEXT NOT NULL,
          mtime_ms REAL NOT NULL,
          file_size INTEGER NOT NULL,
          scanned_at INTEGER NOT NULL
        );

        CREATE TABLE skill_usage_events (
          source_path TEXT NOT NULL REFERENCES skill_usage_sources(source_path) ON DELETE CASCADE,
          event_index INTEGER NOT NULL,
          agent TEXT NOT NULL,
          skill TEXT NOT NULL,
          occurred_at INTEGER NOT NULL,
          session_id TEXT,
          cwd TEXT,
          skill_hash TEXT,
          PRIMARY KEY (source_path, event_index)
        );

        CREATE INDEX skill_usage_events_skill_idx
          ON skill_usage_events (agent, skill, occurred_at);
        CREATE INDEX skill_usage_events_session_idx
          ON skill_usage_events (session_id)
          WHERE session_id IS NOT NULL;

        CREATE TABLE skill_sync_bindings (
          local_skill_path TEXT PRIMARY KEY,
          portable_identity TEXT NOT NULL DEFAULT '',
          remote_skill_id TEXT NOT NULL UNIQUE,
          remote_updated_at INTEGER NOT NULL,
          remote_version INTEGER NOT NULL DEFAULT 1,
          last_content_hash TEXT NOT NULL DEFAULT '',
          last_synced_at INTEGER NOT NULL,
          direction TEXT NOT NULL
        );

        CREATE UNIQUE INDEX skill_sync_portable_identity_idx
          ON skill_sync_bindings (portable_identity)
          WHERE portable_identity <> '';

        CREATE TABLE session_sync_bindings (
          local_session_key TEXT PRIMARY KEY REFERENCES sessions(session_key) ON DELETE CASCADE,
          remote_session_id TEXT NOT NULL UNIQUE,
          last_local_revision TEXT NOT NULL,
          last_remote_revision TEXT NOT NULL,
          last_synced_at INTEGER NOT NULL,
          direction TEXT NOT NULL
        );

        CREATE TABLE api_provider_keys (
          target TEXT NOT NULL,
          provider_id TEXT NOT NULL,
          api_key TEXT NOT NULL,
          updated_at INTEGER NOT NULL,
          PRIMARY KEY (target, provider_id)
        );

        CREATE TABLE session_migrations (
          id TEXT PRIMARY KEY,
          source_session_key TEXT NOT NULL,
          source_agent TEXT NOT NULL,
          target_agent TEXT NOT NULL,
          target_session_id TEXT NOT NULL,
          target_file_path TEXT NOT NULL,
          strategy TEXT NOT NULL,
          created_at INTEGER NOT NULL
        );

        CREATE INDEX session_migrations_source_idx
          ON session_migrations (source_session_key, created_at DESC, id DESC);
      `,
      `
        CREATE TABLE app_settings (
          key TEXT PRIMARY KEY,
          value_text TEXT,
          updated_at INTEGER NOT NULL
        );

        CREATE TABLE app_aux_state (
          id INTEGER PRIMARY KEY CHECK (id = 1),
          payload TEXT NOT NULL,
          updated_at INTEGER NOT NULL
        );

        CREATE TABLE saved_searches (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          name TEXT NOT NULL UNIQUE,
          options TEXT NOT NULL,
          created_at INTEGER NOT NULL,
          last_used_at INTEGER,
          use_count INTEGER NOT NULL DEFAULT 0
        );

        CREATE TABLE search_history (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          query TEXT NOT NULL,
          result_count INTEGER NOT NULL DEFAULT 0,
          searched_at INTEGER NOT NULL,
          options TEXT
        );

        CREATE INDEX search_history_time_idx
          ON search_history (searched_at DESC, id DESC);

        CREATE TABLE automation_chats (
          id TEXT PRIMARY KEY,
          title TEXT NOT NULL,
          configured_agent_id TEXT NOT NULL,
          model_id TEXT,
          channel_id TEXT,
          last_error TEXT,
          created_at INTEGER NOT NULL,
          updated_at INTEGER NOT NULL
        );

        CREATE TABLE automation_chat_messages (
          id TEXT PRIMARY KEY,
          chat_id TEXT NOT NULL REFERENCES automation_chats(id) ON DELETE CASCADE,
          role TEXT NOT NULL,
          content TEXT NOT NULL,
          is_local INTEGER NOT NULL DEFAULT 0,
          sequence INTEGER NOT NULL,
          created_at INTEGER NOT NULL
        );

        CREATE INDEX automation_chat_messages_order_idx
          ON automation_chat_messages (chat_id, sequence);

        CREATE TABLE automation_chat_events (
          id TEXT PRIMARY KEY,
          chat_id TEXT NOT NULL REFERENCES automation_chats(id) ON DELETE CASCADE,
          message_id TEXT NOT NULL REFERENCES automation_chat_messages(id) ON DELETE CASCADE,
          type TEXT NOT NULL,
          content TEXT NOT NULL,
          agent_id TEXT,
          name TEXT,
          from_agent_id TEXT,
          to_agent_id TEXT,
          request_id TEXT,
          request_state TEXT,
          decision TEXT,
          metadata TEXT,
          sequence INTEGER NOT NULL,
          created_at INTEGER NOT NULL
        );

        CREATE INDEX automation_chat_events_order_idx
          ON automation_chat_events (message_id, sequence);

        CREATE TABLE runtime_sessions (
          id TEXT PRIMARY KEY,
          chat_id TEXT NOT NULL REFERENCES automation_chats(id) ON DELETE CASCADE,
          runtime_id TEXT,
          state TEXT,
          provider_session_id TEXT,
          runtime_state TEXT,
          conversation TEXT,
          created_at INTEGER NOT NULL,
          updated_at INTEGER NOT NULL
        );

        CREATE INDEX runtime_sessions_chat_idx
          ON runtime_sessions (chat_id);

        CREATE TABLE mcp_servers (
          id TEXT PRIMARY KEY,
          name TEXT NOT NULL,
          transport TEXT NOT NULL,
          command TEXT,
          args TEXT NOT NULL,
          url TEXT,
          env TEXT NOT NULL,
          headers TEXT NOT NULL DEFAULT '{}',
          enabled INTEGER NOT NULL DEFAULT 1,
          exposure_mode TEXT NOT NULL DEFAULT 'indexed' CHECK (exposure_mode IN ('indexed', 'direct')),
          disabled_tools TEXT NOT NULL DEFAULT '[]',
          status TEXT NOT NULL DEFAULT 'untested',
          last_error TEXT,
          last_tested_at INTEGER,
          created_at INTEGER NOT NULL,
          updated_at INTEGER NOT NULL
        );

        CREATE TABLE mcp_tools (
          server_id TEXT NOT NULL REFERENCES mcp_servers(id) ON DELETE CASCADE,
          name TEXT NOT NULL,
          description TEXT,
          input_schema TEXT NOT NULL,
          read_only INTEGER NOT NULL DEFAULT 0,
          sequence INTEGER NOT NULL,
          PRIMARY KEY (server_id, name)
        );

        CREATE TABLE runtime_invocations (
          id TEXT PRIMARY KEY,
          initiator TEXT NOT NULL CHECK (initiator = 'agentrecall'),
          surface TEXT NOT NULL,
          role TEXT,
          owner_reference TEXT NOT NULL DEFAULT '{}',
          runtime_id TEXT NOT NULL,
          channel_id TEXT,
          environment_id TEXT NOT NULL DEFAULT 'local',
          status TEXT NOT NULL CHECK (status IN ('pending', 'completed', 'failed', 'cancelled', 'timed_out')),
          started_at INTEGER NOT NULL,
          finished_at INTEGER,
          error TEXT
        );

        CREATE INDEX runtime_invocations_started_idx
          ON runtime_invocations (started_at DESC, id DESC);

        CREATE TABLE runtime_session_bindings (
          invocation_id TEXT NOT NULL REFERENCES runtime_invocations(id) ON DELETE CASCADE,
          runtime_id TEXT NOT NULL,
          channel_id TEXT NOT NULL DEFAULT '',
          environment_id TEXT NOT NULL DEFAULT 'local',
          runtime_session_id TEXT NOT NULL,
          runtime_turn_id TEXT,
          relation TEXT NOT NULL CHECK (relation IN ('created', 'continued')),
          bound_at INTEGER NOT NULL,
          PRIMARY KEY (invocation_id, runtime_id, channel_id, environment_id, runtime_session_id)
        );

        CREATE INDEX runtime_session_bindings_session_idx
          ON runtime_session_bindings (environment_id, runtime_id, runtime_session_id, relation);
      `,
      `
        CREATE TABLE evaluation_datasets (
          id TEXT PRIMARY KEY,
          name TEXT NOT NULL,
          description TEXT NOT NULL,
          created_at INTEGER NOT NULL,
          updated_at INTEGER NOT NULL
        );

        CREATE TABLE evaluation_dataset_items (
          id TEXT PRIMARY KEY,
          dataset_id TEXT NOT NULL REFERENCES evaluation_datasets(id) ON DELETE CASCADE,
          input TEXT NOT NULL,
          expected_output TEXT,
          metadata TEXT NOT NULL,
          sequence INTEGER NOT NULL
        );

        CREATE INDEX evaluation_dataset_items_order_idx
          ON evaluation_dataset_items (dataset_id, sequence);

        CREATE TABLE evaluation_evaluators (
          id TEXT PRIMARY KEY,
          name TEXT NOT NULL,
          kind TEXT NOT NULL,
          prompt TEXT,
          agent_id TEXT,
          runtime_id TEXT,
          threshold REAL NOT NULL,
          enabled INTEGER NOT NULL,
          dimension TEXT,
          priority TEXT,
          max_tool_failures INTEGER,
          max_turns INTEGER,
          max_tool_calls INTEGER,
          max_total_tokens INTEGER,
          max_duration_ms INTEGER,
          script_mode TEXT,
          script TEXT,
          command TEXT,
          command_args TEXT,
          subject TEXT,
          timeout_ms INTEGER,
          created_at INTEGER NOT NULL,
          updated_at INTEGER NOT NULL
        );

        CREATE TABLE evaluation_experiments (
          id TEXT PRIMARY KEY,
          name TEXT NOT NULL,
          dataset_id TEXT NOT NULL REFERENCES evaluation_datasets(id),
          agent_id TEXT NOT NULL,
          repetitions INTEGER NOT NULL,
          source TEXT,
          scoring TEXT,
          stages TEXT,
          stage_by_evaluator_id TEXT,
          skill_name TEXT,
          skill_hash TEXT,
          graph TEXT,
          created_at INTEGER NOT NULL,
          updated_at INTEGER NOT NULL
        );

        CREATE INDEX evaluation_experiments_skill_idx
          ON evaluation_experiments (skill_name)
          WHERE skill_name IS NOT NULL;

        CREATE TABLE evaluation_experiment_evaluators (
          experiment_id TEXT NOT NULL REFERENCES evaluation_experiments(id) ON DELETE CASCADE,
          evaluator_id TEXT NOT NULL REFERENCES evaluation_evaluators(id),
          sequence INTEGER NOT NULL,
          PRIMARY KEY (experiment_id, evaluator_id)
        );

        CREATE TABLE evaluation_runs (
          id TEXT PRIMARY KEY,
          experiment_id TEXT NOT NULL REFERENCES evaluation_experiments(id) ON DELETE CASCADE,
          status TEXT NOT NULL,
          agent_revision_id TEXT,
          skill_hash TEXT,
          engine TEXT,
          scored_case_count INTEGER,
          unscored_case_count INTEGER,
          started_at INTEGER NOT NULL,
          finished_at INTEGER,
          average_score REAL,
          minimum_score REAL,
          pass_rate REAL,
          coverage REAL,
          dimensions TEXT,
          stage_scores TEXT,
          rubric_hash TEXT,
          consistency TEXT,
          scoring_version INTEGER,
          total_duration_ms INTEGER,
          error TEXT
        );

        CREATE INDEX evaluation_runs_started_idx
          ON evaluation_runs (started_at DESC);
        CREATE INDEX evaluation_runs_experiment_started_idx
          ON evaluation_runs (experiment_id, started_at DESC);

        CREATE TABLE evaluation_case_results (
          id TEXT PRIMARY KEY,
          run_id TEXT NOT NULL REFERENCES evaluation_runs(id) ON DELETE CASCADE,
          dataset_item_id TEXT NOT NULL,
          repetition INTEGER NOT NULL,
          input TEXT NOT NULL,
          expected_output TEXT,
          output TEXT NOT NULL,
          error TEXT,
          duration_ms INTEGER NOT NULL,
          session_key TEXT,
          skill_name TEXT,
          skill_hash TEXT,
          skill_content_length INTEGER,
          unscored_reason TEXT,
          gate_passed INTEGER,
          score REAL,
          passed INTEGER,
          coverage REAL,
          dimensions TEXT,
          by_label TEXT,
          skipped_evaluator_ids TEXT,
          skipped_stage_ids TEXT,
          artifact_origin_kind TEXT,
          artifact_origin_reference TEXT,
          artifact_files TEXT
        );

        CREATE INDEX evaluation_case_results_run_idx
          ON evaluation_case_results (run_id);
        CREATE INDEX evaluation_case_results_session_idx
          ON evaluation_case_results (session_key)
          WHERE session_key IS NOT NULL;

        CREATE TABLE evaluation_case_nodes (
          case_result_id TEXT NOT NULL REFERENCES evaluation_case_results(id) ON DELETE CASCADE,
          node_id TEXT NOT NULL,
          node_type TEXT NOT NULL,
          node_version INTEGER NOT NULL,
          role TEXT NOT NULL CHECK (role IN ('prepare', 'judge')),
          status TEXT NOT NULL CHECK (status IN ('pass', 'fail', 'excused', 'error', 'pending', 'disabled')),
          pending_reason TEXT,
          pending_upstream TEXT,
          started_at INTEGER,
          finished_at INTEGER,
          duration_ms INTEGER,
          attribution TEXT,
          produced_outputs TEXT,
          facts TEXT,
          sequence INTEGER NOT NULL,
          PRIMARY KEY (case_result_id, node_id)
        );

        CREATE INDEX evaluation_case_nodes_order_idx
          ON evaluation_case_nodes (case_result_id, sequence);

        CREATE TABLE evaluation_case_verdicts (
          case_result_id TEXT NOT NULL REFERENCES evaluation_case_results(id) ON DELETE CASCADE,
          verdict_id TEXT NOT NULL,
          node_id TEXT NOT NULL,
          node_type TEXT NOT NULL,
          evaluator_id TEXT,
          status TEXT NOT NULL CHECK (status IN ('met', 'unmet', 'uncertain')),
          raw REAL,
          threshold REAL,
          labels TEXT NOT NULL DEFAULT '{}',
          reason TEXT,
          evidence TEXT,
          failed_criteria TEXT,
          duration_ms INTEGER,
          sequence INTEGER NOT NULL,
          PRIMARY KEY (case_result_id, verdict_id)
        );

        CREATE INDEX evaluation_case_verdicts_node_idx
          ON evaluation_case_verdicts (case_result_id, node_id);

        CREATE TABLE evaluation_scores (
          case_result_id TEXT NOT NULL REFERENCES evaluation_case_results(id) ON DELETE CASCADE,
          evaluator_id TEXT NOT NULL,
          dimension TEXT NOT NULL,
          score REAL NOT NULL,
          passed INTEGER NOT NULL,
          reason TEXT,
          evidence TEXT,
          failed_criteria TEXT,
          duration_ms INTEGER NOT NULL,
          token_count INTEGER,
          estimated_cost REAL,
          PRIMARY KEY (case_result_id, evaluator_id, dimension)
        );

        CREATE TABLE evaluation_subjects (
          id TEXT PRIMARY KEY,
          subject_type TEXT NOT NULL CHECK (subject_type IN ('session', 'turn', 'span')),
          session_key TEXT REFERENCES sessions(session_key) ON DELETE CASCADE,
          turn_id TEXT REFERENCES session_turns(id) ON DELETE CASCADE,
          span_id TEXT REFERENCES trace_spans(id) ON DELETE CASCADE,
          CHECK (
            (subject_type = 'session' AND session_key IS NOT NULL AND turn_id IS NULL AND span_id IS NULL) OR
            (subject_type = 'turn' AND session_key IS NULL AND turn_id IS NOT NULL AND span_id IS NULL) OR
            (subject_type = 'span' AND session_key IS NULL AND turn_id IS NULL AND span_id IS NOT NULL)
          )
        );

        CREATE UNIQUE INDEX evaluation_subject_session_idx
          ON evaluation_subjects (session_key)
          WHERE subject_type = 'session';
        CREATE UNIQUE INDEX evaluation_subject_turn_idx
          ON evaluation_subjects (turn_id)
          WHERE subject_type = 'turn';
        CREATE UNIQUE INDEX evaluation_subject_span_idx
          ON evaluation_subjects (span_id)
          WHERE subject_type = 'span';

        CREATE TABLE evaluation_results (
          id TEXT PRIMARY KEY,
          subject_id TEXT NOT NULL REFERENCES evaluation_subjects(id) ON DELETE CASCADE,
          evaluator_id TEXT,
          metric TEXT NOT NULL,
          score REAL,
          label TEXT,
          passed INTEGER,
          explanation TEXT,
          evidence TEXT,
          evaluator_version TEXT,
          created_at INTEGER NOT NULL
        );

        CREATE INDEX evaluation_results_subject_idx
          ON evaluation_results (subject_id, created_at DESC);

        CREATE TABLE memory_cards (
          id TEXT PRIMARY KEY,
          project_path TEXT NOT NULL,
          kind TEXT NOT NULL CHECK (kind IN ('experience', 'decision')),
          problem TEXT NOT NULL,
          solution TEXT NOT NULL,
          previous_solution TEXT,
          failed_attempts TEXT NOT NULL DEFAULT '[]',
          keywords TEXT NOT NULL DEFAULT '[]',
          status TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'superseded')),
          superseded_by TEXT REFERENCES memory_cards(id) ON DELETE SET NULL,
          search_text TEXT NOT NULL,
          model TEXT NOT NULL DEFAULT '',
          created_at INTEGER NOT NULL,
          updated_at INTEGER NOT NULL
        );

        CREATE INDEX memory_cards_project_idx
          ON memory_cards (project_path, status, updated_at DESC);

        CREATE TABLE memory_card_sources (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          card_id TEXT NOT NULL REFERENCES memory_cards(id) ON DELETE CASCADE,
          session_key TEXT NOT NULL REFERENCES sessions(session_key) ON DELETE CASCADE,
          first_turn_index INTEGER NOT NULL,
          last_turn_index INTEGER NOT NULL CHECK (last_turn_index >= first_turn_index),
          created_at INTEGER NOT NULL
        );

        CREATE INDEX memory_card_sources_card_idx
          ON memory_card_sources (card_id);
        CREATE INDEX memory_card_sources_session_idx
          ON memory_card_sources (session_key);

        CREATE TRIGGER memory_card_sources_delete_orphan
          AFTER DELETE ON memory_card_sources
          BEGIN
            DELETE FROM memory_cards
            WHERE id = OLD.card_id
              AND NOT EXISTS (
                SELECT 1 FROM memory_card_sources WHERE card_id = OLD.card_id
              );
          END;

        CREATE TABLE memory_extraction_state (
          session_key TEXT PRIMARY KEY REFERENCES sessions(session_key) ON DELETE CASCADE,
          last_extracted_turn_index INTEGER,
          observed_signature TEXT,
          status TEXT NOT NULL CHECK (status IN ('pending', 'succeeded', 'succeeded_no_output', 'failed')),
          attempts INTEGER NOT NULL DEFAULT 0,
          next_retry_at INTEGER,
          input_tokens INTEGER,
          output_tokens INTEGER,
          last_error TEXT,
          last_run_at INTEGER,
          updated_at INTEGER NOT NULL
        );
      `,
      `
        CREATE VIRTUAL TABLE sessions_fts USING fts5(
          custom_title,
          original_title,
          first_question,
          project_path,
          raw_id,
          ai_summary,
          content='sessions',
          content_rowid='rowid',
          tokenize='trigram'
        );

        CREATE TRIGGER sessions_fts_ai AFTER INSERT ON sessions BEGIN
          INSERT INTO sessions_fts(rowid, custom_title, original_title, first_question, project_path, raw_id, ai_summary)
          VALUES (new.rowid, new.custom_title, new.original_title, new.first_question, new.project_path, new.raw_id, new.ai_summary);
        END;

        CREATE TRIGGER sessions_fts_ad AFTER DELETE ON sessions BEGIN
          INSERT INTO sessions_fts(sessions_fts, rowid, custom_title, original_title, first_question, project_path, raw_id, ai_summary)
          VALUES ('delete', old.rowid, old.custom_title, old.original_title, old.first_question, old.project_path, old.raw_id, old.ai_summary);
        END;

        CREATE TRIGGER sessions_fts_au AFTER UPDATE OF custom_title, original_title, first_question, project_path, raw_id, ai_summary ON sessions BEGIN
          INSERT INTO sessions_fts(sessions_fts, rowid, custom_title, original_title, first_question, project_path, raw_id, ai_summary)
          VALUES ('delete', old.rowid, old.custom_title, old.original_title, old.first_question, old.project_path, old.raw_id, old.ai_summary);
          INSERT INTO sessions_fts(rowid, custom_title, original_title, first_question, project_path, raw_id, ai_summary)
          VALUES (new.rowid, new.custom_title, new.original_title, new.first_question, new.project_path, new.raw_id, new.ai_summary);
        END;

        CREATE VIRTUAL TABLE session_turns_fts USING fts5(
          search_text,
          content='session_turns',
          content_rowid='rowid',
          tokenize='trigram'
        );

        CREATE TRIGGER session_turns_fts_ai AFTER INSERT ON session_turns BEGIN
          INSERT INTO session_turns_fts(rowid, search_text)
          VALUES (new.rowid, new.search_text);
        END;

        CREATE TRIGGER session_turns_fts_ad AFTER DELETE ON session_turns BEGIN
          INSERT INTO session_turns_fts(session_turns_fts, rowid, search_text)
          VALUES ('delete', old.rowid, old.search_text);
        END;

        CREATE TRIGGER session_turns_fts_au AFTER UPDATE OF search_text ON session_turns BEGIN
          INSERT INTO session_turns_fts(session_turns_fts, rowid, search_text)
          VALUES ('delete', old.rowid, old.search_text);
          INSERT INTO session_turns_fts(rowid, search_text)
          VALUES (new.rowid, new.search_text);
        END;

        CREATE VIRTUAL TABLE memory_cards_fts USING fts5(
          search_text,
          content='memory_cards',
          content_rowid='rowid',
          tokenize='trigram'
        );

        CREATE TRIGGER memory_cards_fts_ai AFTER INSERT ON memory_cards BEGIN
          INSERT INTO memory_cards_fts(rowid, search_text)
          VALUES (new.rowid, new.search_text);
        END;

        CREATE TRIGGER memory_cards_fts_ad AFTER DELETE ON memory_cards BEGIN
          INSERT INTO memory_cards_fts(memory_cards_fts, rowid, search_text)
          VALUES ('delete', old.rowid, old.search_text);
        END;

        CREATE TRIGGER memory_cards_fts_au AFTER UPDATE OF search_text ON memory_cards BEGIN
          INSERT INTO memory_cards_fts(memory_cards_fts, rowid, search_text)
          VALUES ('delete', old.rowid, old.search_text);
          INSERT INTO memory_cards_fts(rowid, search_text)
          VALUES (new.rowid, new.search_text);
        END;
      `,
    ],
  },
  {
    version: 2,
    name: "Persist Codex fork origins",
    statements: [
      "ALTER TABLE sessions ADD COLUMN forked_from_id TEXT",
      "ALTER TABLE sessions ADD COLUMN forked_from_ordinal_exclusive INTEGER",
      // Re-read existing headers once, including those of unchanged rollouts.
      `UPDATE sessions SET content_indexed_mtime_ms = 0
        WHERE storage_environment_id = 'local' AND team_snapshot_key IS NULL
          AND source IN ('codex-cli', 'codex-app', 'stepcode-codex', 'tcodex-cli')`,
    ],
  },
  {
    version: 3,
    name: "add per-environment collection limits",
    statements: [
      `ALTER TABLE environments ADD COLUMN collection_timeout_seconds INTEGER NOT NULL DEFAULT 90
        CHECK (typeof(collection_timeout_seconds) = 'integer' AND collection_timeout_seconds BETWEEN 10 AND 3600)`,
      `ALTER TABLE environments ADD COLUMN collection_max_buffer_mib INTEGER NOT NULL DEFAULT 128
        CHECK (typeof(collection_max_buffer_mib) = 'integer' AND collection_max_buffer_mib BETWEEN 1 AND 256)`,
    ],
  },
  {
    version: 4,
    name: "Recount DeepSeek Harness fork and Antigravity usage",
    statements: [
      // DeepSeek Harness usage keys now name the call so fork copies match their
      // parent, and Antigravity keys carry the conversation; re-read unchanged
      // files once so stored usage rows take the new keys.
      `UPDATE sessions SET content_indexed_mtime_ms = 0
        WHERE storage_environment_id = 'local' AND team_snapshot_key IS NULL
          AND source IN ('deepseek-cli', 'antigravity', 'antigravity-cli')`,
    ],
  },
  {
    version: 5,
    name: "Retry experience card extractions that failed on model setup",
    statements: [
      // A rejected key, rate limit or network outage now stops the run without
      // failing Sessions; give back the Sessions those errors had used up.
      `UPDATE memory_extraction_state
        SET status = 'pending', attempts = 0, next_retry_at = NULL
        WHERE status = 'failed'
          AND (last_error LIKE 'The model call failed: 401%'
            OR last_error LIKE 'The model call failed: 403%'
            OR last_error LIKE 'The model call failed: 429%'
            OR last_error LIKE 'The model call failed: Connection error%'
            OR last_error LIKE 'The model call failed: Request timed out%')`,
    ],
  },
  {
    version: 6,
    name: "Add session family, collaboration span, and context query indexes",
    statements: [
      `CREATE INDEX IF NOT EXISTS sessions_family_parent_idx
        ON sessions (environment_id, source, parent_session_id)
        WHERE team_snapshot_key IS NULL AND parent_session_id IS NOT NULL`,
      `CREATE INDEX IF NOT EXISTS sessions_family_raw_idx
        ON sessions (environment_id, raw_id, source)
        WHERE team_snapshot_key IS NULL`,
      `CREATE INDEX IF NOT EXISTS trace_spans_turn_kind_idx
        ON trace_spans (turn_id, kind)`,
      `CREATE INDEX IF NOT EXISTS trace_spans_collab_idx
        ON trace_spans (turn_id, kind, span_index)
        WHERE kind = 'event' AND json_extract(attributes, '$.collaboration') IS NOT NULL`,
      `CREATE INDEX IF NOT EXISTS token_events_session_time_idx
        ON token_events (session_key, occurred_at, dedupe_key)`,
    ],
  },
  {
    version: 7,
    name: "Add daily token usage rollup and turn activity covering index",
    statements: [
      `CREATE INDEX IF NOT EXISTS session_turns_activity_idx
        ON session_turns (session_key, ended_at, started_at)`,
      `CREATE TABLE IF NOT EXISTS daily_token_usage (
        day_key TEXT PRIMARY KEY,
        input_tokens INTEGER NOT NULL DEFAULT 0,
        output_tokens INTEGER NOT NULL DEFAULT 0,
        cached_input_tokens INTEGER NOT NULL DEFAULT 0,
        cache_creation_input_tokens INTEGER NOT NULL DEFAULT 0,
        reasoning_output_tokens INTEGER NOT NULL DEFAULT 0,
        total_tokens INTEGER NOT NULL DEFAULT 0
      )`,
      `CREATE TABLE IF NOT EXISTS daily_token_usage_dirty (
        day_key TEXT PRIMARY KEY
      )`,
      `CREATE TABLE IF NOT EXISTS daily_token_usage_meta (
        key TEXT PRIMARY KEY,
        value TEXT NOT NULL
      )`,
      `CREATE TRIGGER IF NOT EXISTS token_events_daily_ai
        AFTER INSERT ON token_events
        BEGIN
          INSERT OR IGNORE INTO daily_token_usage_dirty (day_key)
          VALUES (date(NEW.occurred_at / 1000, 'unixepoch', 'localtime'));
        END`,
      `CREATE TRIGGER IF NOT EXISTS token_events_daily_au
        AFTER UPDATE ON token_events
        BEGIN
          INSERT OR IGNORE INTO daily_token_usage_dirty (day_key)
          VALUES (date(OLD.occurred_at / 1000, 'unixepoch', 'localtime'));
          INSERT OR IGNORE INTO daily_token_usage_dirty (day_key)
          VALUES (date(NEW.occurred_at / 1000, 'unixepoch', 'localtime'));
        END`,
      `CREATE TRIGGER IF NOT EXISTS token_events_daily_ad
        AFTER DELETE ON token_events
        BEGIN
          INSERT OR IGNORE INTO daily_token_usage_dirty (day_key)
          VALUES (date(OLD.occurred_at / 1000, 'unixepoch', 'localtime'));
        END`,
    ],
  },
  {
    version: 8,
    name: "Add covering index for skill evaluation turn baseline",
    statements: [
      `CREATE INDEX IF NOT EXISTS session_turns_baseline_idx
        ON session_turns (synthetic, total_tokens, error_count, started_at, ended_at)
        WHERE synthetic = 0`,
    ],
  },
  {
    version: 9,
    name: "Add lookup indexes for turn derivation, runtime bindings, session paths, and skill queries",
    statements: [
      `CREATE INDEX IF NOT EXISTS session_turns_derivation_idx
        ON session_turns (session_key, derivation_version)`,
      `CREATE INDEX IF NOT EXISTS runtime_session_bindings_lookup_idx
        ON runtime_session_bindings (environment_id, runtime_session_id, runtime_id, relation)`,
      `CREATE INDEX IF NOT EXISTS sessions_file_path_idx
        ON sessions (file_path)
        WHERE team_snapshot_key IS NULL`,
      `CREATE INDEX IF NOT EXISTS sessions_raw_id_idx
        ON sessions (raw_id, file_mtime_ms DESC)
        WHERE team_snapshot_key IS NULL`,
      `CREATE INDEX IF NOT EXISTS sessions_mtime_idx
        ON sessions (file_mtime_ms DESC)
        WHERE team_snapshot_key IS NULL AND hidden = 0`,
      `CREATE INDEX IF NOT EXISTS skill_usage_events_lower_skill_idx
        ON skill_usage_events (lower(skill), occurred_at DESC)`,
    ],
  },
  {
    version: 10,
    name: "Persist token model identifiers and estimated session and turn costs",
    statements: [
      "ALTER TABLE token_events ADD COLUMN model TEXT",
      "ALTER TABLE token_events ADD COLUMN estimated_cost_usd REAL",
      "ALTER TABLE sessions ADD COLUMN estimated_cost_usd REAL",
      "ALTER TABLE session_turns ADD COLUMN estimated_cost_usd REAL",
      // Re-read existing local token-bearing sessions once so token model names
      // and estimated session/turn costs backfill without touching user state.
      `UPDATE sessions SET content_indexed_mtime_ms = 0
        WHERE storage_environment_id = 'local' AND team_snapshot_key IS NULL
          AND total_tokens > 0`,
    ],
  },
  {
    version: 11,
    name: "Refresh OMP images and reconcile preview migration history",
    statements: [
      // Preview v4 refreshed OMP images instead of usage. Preview v5 covered
      // the missed usage refresh but occupied the released Memory retry version.
      `UPDATE sessions SET content_indexed_mtime_ms = 0
        WHERE storage_environment_id = 'local' AND team_snapshot_key IS NULL
          AND source IN ('deepseek-cli', 'antigravity', 'antigravity-cli')
          AND EXISTS (SELECT 1 FROM schema_migrations
            WHERE version = 4 AND name = 'Refresh locally indexed OMP image attachments')
          AND NOT EXISTS (SELECT 1 FROM schema_migrations
            WHERE version = 5 AND name = 'Refresh OMP images and reconcile preview migration history')`,
      `UPDATE sessions SET content_indexed_mtime_ms = 0
        WHERE environment_id = 'local' AND storage_environment_id = 'local'
          AND team_snapshot_key IS NULL AND source = 'omp-cli'
          AND EXISTS (SELECT 1 FROM session_attachments
            WHERE session_attachments.session_key = sessions.session_key AND preview_kind = 'image')
          AND NOT EXISTS (SELECT 1 FROM schema_migrations
            WHERE (version = 4 AND name = 'Refresh locally indexed OMP image attachments')
               OR (version = 5 AND name = 'Refresh OMP images and reconcile preview migration history'))`,
      `UPDATE memory_extraction_state
        SET status = 'pending', attempts = 0, next_retry_at = NULL
        WHERE status = 'failed'
          AND (last_error LIKE 'The model call failed: 401%'
            OR last_error LIKE 'The model call failed: 403%'
            OR last_error LIKE 'The model call failed: 429%'
            OR last_error LIKE 'The model call failed: Connection error%'
            OR last_error LIKE 'The model call failed: Request timed out%')
          AND EXISTS (SELECT 1 FROM schema_migrations
            WHERE version = 5 AND name = 'Refresh OMP images and reconcile preview migration history')`,
    ],
  },
  {
    version: 12,
    name: "Track indexed conversation content for AI summaries",
    statements: [
      "ALTER TABLE sessions ADD COLUMN summary_content_digest TEXT",
      "ALTER TABLE sessions ADD COLUMN ai_summary_content_digest TEXT",
    ],
  },
  {
    version: 13,
    name: "Use ON CONFLICT DO NOTHING in daily token dirty triggers and retry cost backfill",
    statements: [
      // SQLite overrides legacy `INSERT OR IGNORE` inside triggers with ABORT when
      // fired by an outer `INSERT ... ON CONFLICT DO UPDATE` statement. Switching
      // to `ON CONFLICT DO NOTHING` keeps token_events UPSERTs safe when updating
      // existing rows in place (such as backfilling model names and costs).
      "DROP TRIGGER IF EXISTS token_events_daily_ai",
      "DROP TRIGGER IF EXISTS token_events_daily_au",
      "DROP TRIGGER IF EXISTS token_events_daily_ad",
      `CREATE TRIGGER token_events_daily_ai
        AFTER INSERT ON token_events
        BEGIN
          INSERT INTO daily_token_usage_dirty (day_key)
          VALUES (date(NEW.occurred_at / 1000, 'unixepoch', 'localtime'))
          ON CONFLICT DO NOTHING;
        END`,
      `CREATE TRIGGER token_events_daily_au
        AFTER UPDATE OF occurred_at, input_tokens, output_tokens, cached_input_tokens,
          cache_creation_input_tokens, reasoning_output_tokens, total_tokens ON token_events
        BEGIN
          INSERT INTO daily_token_usage_dirty (day_key)
          VALUES (date(OLD.occurred_at / 1000, 'unixepoch', 'localtime'))
          ON CONFLICT DO NOTHING;
          INSERT INTO daily_token_usage_dirty (day_key)
          VALUES (date(NEW.occurred_at / 1000, 'unixepoch', 'localtime'))
          ON CONFLICT DO NOTHING;
        END`,
      `CREATE TRIGGER token_events_daily_ad
        AFTER DELETE ON token_events
        BEGIN
          INSERT INTO daily_token_usage_dirty (day_key)
          VALUES (date(OLD.occurred_at / 1000, 'unixepoch', 'localtime'))
          ON CONFLICT DO NOTHING;
        END`,
      `UPDATE sessions SET content_indexed_mtime_ms = 0
        WHERE storage_environment_id = 'local' AND team_snapshot_key IS NULL
          AND total_tokens > 0 AND estimated_cost_usd IS NULL`,
    ],
  },
  {
    version: 14,
    name: "Persist per-session model usage breakdowns and per-turn model lists",
    statements: [
      "ALTER TABLE sessions ADD COLUMN model_usage_json TEXT",
      "ALTER TABLE session_turns ADD COLUMN models TEXT",
      // Populate session-level model breakdowns immediately from indexed token_events.
      `UPDATE sessions
        SET model_usage_json = (
          SELECT json_group_array(
            json_object(
              'model', grouped.model,
              'calls', grouped.calls,
              'totalTokens', grouped.total_tokens,
              'estimatedCostUsd', grouped.estimated_cost_usd
            )
            ORDER BY grouped.total_tokens DESC, grouped.calls DESC, grouped.model ASC
          )
          FROM (
            SELECT
              model,
              count(*) AS calls,
              sum(total_tokens) AS total_tokens,
              CASE
                WHEN count(estimated_cost_usd) > 0 THEN sum(estimated_cost_usd)
                ELSE NULL
              END AS estimated_cost_usd
            FROM token_events
            WHERE token_events.session_key = sessions.session_key
              AND token_events.model IS NOT NULL
              AND trim(token_events.model) <> ''
            GROUP BY model
          ) grouped
        )
        WHERE EXISTS (
          SELECT 1
          FROM token_events
          WHERE token_events.session_key = sessions.session_key
            AND token_events.model IS NOT NULL
            AND trim(token_events.model) <> ''
        )`,
      // Re-derive per-turn model lists once in the background for local sessions that have model data.
      `UPDATE sessions SET content_indexed_mtime_ms = 0
        WHERE storage_environment_id = 'local' AND team_snapshot_key IS NULL
          AND model_usage_json IS NOT NULL`,
    ],
  },
  {
    version: 15,
    name: "Index searchable SSH message text independently of full session details",
    statements: [
      "ALTER TABLE sessions ADD COLUMN ssh_search_digest TEXT",
      `CREATE TABLE ssh_search_messages (
        session_key TEXT NOT NULL REFERENCES sessions(session_key) ON DELETE CASCADE ON UPDATE CASCADE,
        message_index INTEGER NOT NULL,
        role TEXT NOT NULL,
        content TEXT NOT NULL,
        PRIMARY KEY (session_key, message_index)
      )`,
      `CREATE VIRTUAL TABLE ssh_search_fts USING fts5(content, content='ssh_search_messages', tokenize='trigram')`,
      `CREATE TRIGGER ssh_search_ai AFTER INSERT ON ssh_search_messages BEGIN
        INSERT INTO ssh_search_fts(rowid, content) VALUES (new.rowid, new.content);
      END`,
      `CREATE TRIGGER ssh_search_ad AFTER DELETE ON ssh_search_messages BEGIN
        INSERT INTO ssh_search_fts(ssh_search_fts, rowid, content) VALUES ('delete', old.rowid, old.content);
      END`,
    ],
  },
  {
    version: 16,
    name: "Index reported Codex context windows by session and turn",
    statements: [
      `CREATE INDEX codex_turn_window_idx ON session_raw_events (
        session_key, json_extract(payload, '$.sourceTurnId'), event_index DESC
      ) WHERE kind = 'trace' AND instr(payload, '"modelContextWindow"') > 0
        AND json_extract(payload, '$.eventType') = 'codex.turn.started'`,
    ],
  },
  {
    version: 17,
    name: "Cache optional local question embeddings",
    statements: [
      `CREATE TABLE question_embeddings (
        turn_id TEXT PRIMARY KEY REFERENCES session_turns(id) ON DELETE CASCADE,
        encoder TEXT NOT NULL,
        vector BLOB NOT NULL CHECK (length(vector) = 512),
        norm REAL NOT NULL CHECK (norm > 0)
      )`,
      `CREATE TRIGGER invalidate_question_embedding AFTER UPDATE OF user_text, synthetic ON session_turns
        WHEN NEW.user_text <> OLD.user_text OR NEW.synthetic <> OLD.synthetic BEGIN
          DELETE FROM question_embeddings WHERE turn_id = OLD.id;
        END`,
    ],
  },
  {
    version: 18,
    name: "Return StepCode-labelled sessions to their native Claude Code and Codex sources",
    statements: [
      // StepCode rows hold Claude Code and Codex transcripts under another label, and no current code
      // reads either StepCode source. The forced re-read lets the next scan move them, with favorites,
      // tags and titles, to their native keys; rows whose transcript lived only under ~/.stepcode are
      // pruned with other local files that the scan no longer visits. Team cache rows stay as shared.
      `UPDATE sessions
        SET source = CASE source WHEN 'stepcode-claude' THEN 'claude-cli' ELSE 'codex-cli' END,
          content_indexed_mtime_ms = 0
        WHERE team_snapshot_key IS NULL AND source IN ('stepcode-claude', 'stepcode-codex')`,
    ],
  },
  {
    version: 19,
    name: "Precompute session activity timestamps, turn summary flags, and catalog indexes",
    statements: [
      "ALTER TABLE sessions ADD COLUMN last_activity_at INTEGER NOT NULL DEFAULT 0",
      "ALTER TABLE session_turns ADD COLUMN message_count INTEGER NOT NULL DEFAULT 0",
      "ALTER TABLE session_turns ADD COLUMN span_count INTEGER NOT NULL DEFAULT 0",
      "ALTER TABLE session_turns ADD COLUMN agent_triggered INTEGER NOT NULL DEFAULT 0",
      "ALTER TABLE session_turns ADD COLUMN subagent_execution_start INTEGER NOT NULL DEFAULT 0",
      "DROP VIEW IF EXISTS local_sessions",
      `CREATE VIEW local_sessions AS
        SELECT * FROM sessions WHERE team_snapshot_key IS NULL`,
      // Earlier Qoder indexing folded tiers such as `qmodel_latest` into `qmodel`.
      `UPDATE sessions SET content_indexed_mtime_ms = 0
        WHERE storage_environment_id = 'local' AND team_snapshot_key IS NULL
          AND source IN ('qoder', 'qoder-ide') AND model_usage_json IS NOT NULL`,
      `UPDATE sessions
        SET last_activity_at = coalesce(
          (
            SELECT max(coalesce(turns.ended_at, turns.started_at))
            FROM session_turns turns
            WHERE turns.session_key = sessions.session_key
          ),
          CASE
            WHEN sessions.file_mtime_ms > 0 THEN CAST(sessions.file_mtime_ms AS INTEGER)
            ELSE sessions.started_at
          END,
          sessions.started_at
        )`,
      `UPDATE session_turns
        SET
          message_count = (
            SELECT count(*)
            FROM turn_messages messages
            WHERE messages.turn_id = session_turns.id
          ),
          span_count = (
            SELECT count(*)
            FROM trace_spans spans
            WHERE spans.turn_id = session_turns.id AND spans.kind = 'tool'
          ),
          agent_triggered = CASE WHEN EXISTS (
            SELECT 1
            FROM trace_spans trigger_spans
            WHERE trigger_spans.turn_id = session_turns.id
              AND trigger_spans.kind = 'event'
              AND instr(trigger_spans.attributes, 'codex.collaboration.message') > 0
              AND json_extract(trigger_spans.attributes, '$.collaboration') IS NOT NULL
              AND json_extract(trigger_spans.attributes, '$.eventType') = 'codex.collaboration.message'
              AND json_extract(trigger_spans.attributes, '$.collaboration.triggerTurn') IN (1, 'true')
          ) THEN 1 ELSE 0 END,
          subagent_execution_start = CASE WHEN EXISTS (
            SELECT 1
            FROM trace_spans new_task_spans
            WHERE new_task_spans.turn_id = session_turns.id
              AND new_task_spans.kind = 'event'
              AND instr(new_task_spans.attributes, 'codex.collaboration.message') > 0
              AND json_extract(new_task_spans.attributes, '$.collaboration') IS NOT NULL
              AND json_extract(new_task_spans.attributes, '$.eventType') = 'codex.collaboration.message'
              AND json_extract(new_task_spans.attributes, '$.collaboration.direction') = 'incoming'
              AND json_extract(new_task_spans.attributes, '$.collaboration.triggerTurn') IN (1, 'true')
              AND json_extract(new_task_spans.attributes, '$.collaboration.messageType') = 'new_task'
          ) THEN 1 ELSE 0 END`,
      `CREATE TRIGGER sessions_activity_ai
        AFTER INSERT ON sessions
        WHEN NEW.last_activity_at = 0
        BEGIN
          UPDATE sessions
          SET last_activity_at = coalesce(
            (
              SELECT max(coalesce(turns.ended_at, turns.started_at))
              FROM session_turns turns
              WHERE turns.session_key = NEW.session_key
            ),
            CASE
              WHEN NEW.file_mtime_ms > 0 THEN CAST(NEW.file_mtime_ms AS INTEGER)
              ELSE NEW.started_at
            END,
            NEW.started_at
          )
          WHERE session_key = NEW.session_key;
        END`,
      `CREATE TRIGGER sessions_activity_au
        AFTER UPDATE OF file_mtime_ms, started_at ON sessions
        BEGIN
          UPDATE sessions
          SET last_activity_at = coalesce(
            (
              SELECT max(coalesce(turns.ended_at, turns.started_at))
              FROM session_turns turns
              WHERE turns.session_key = NEW.session_key
            ),
            CASE
              WHEN NEW.file_mtime_ms > 0 THEN CAST(NEW.file_mtime_ms AS INTEGER)
              ELSE NEW.started_at
            END,
            NEW.started_at
          )
          WHERE session_key = NEW.session_key;
        END`,
      `CREATE TRIGGER session_turns_activity_ai
        AFTER INSERT ON session_turns
        BEGIN
          UPDATE sessions
          SET last_activity_at = coalesce(
            (
              SELECT max(coalesce(turns.ended_at, turns.started_at))
              FROM session_turns turns
              WHERE turns.session_key = NEW.session_key
            ),
            CASE
              WHEN sessions.file_mtime_ms > 0 THEN CAST(sessions.file_mtime_ms AS INTEGER)
              ELSE sessions.started_at
            END,
            sessions.started_at
          )
          WHERE session_key = NEW.session_key;
        END`,
      `CREATE TRIGGER session_turns_activity_au
        AFTER UPDATE OF started_at, ended_at, session_key ON session_turns
        BEGIN
          UPDATE sessions
          SET last_activity_at = coalesce(
            (
              SELECT max(coalesce(turns.ended_at, turns.started_at))
              FROM session_turns turns
              WHERE turns.session_key = NEW.session_key
            ),
            CASE
              WHEN sessions.file_mtime_ms > 0 THEN CAST(sessions.file_mtime_ms AS INTEGER)
              ELSE sessions.started_at
            END,
            sessions.started_at
          )
          WHERE session_key = NEW.session_key;
          UPDATE sessions
          SET last_activity_at = coalesce(
            (
              SELECT max(coalesce(turns.ended_at, turns.started_at))
              FROM session_turns turns
              WHERE turns.session_key = OLD.session_key
            ),
            CASE
              WHEN sessions.file_mtime_ms > 0 THEN CAST(sessions.file_mtime_ms AS INTEGER)
              ELSE sessions.started_at
            END,
            sessions.started_at
          )
          WHERE OLD.session_key <> NEW.session_key
            AND session_key = OLD.session_key;
        END`,
      `CREATE TRIGGER session_turns_activity_ad
        AFTER DELETE ON session_turns
        BEGIN
          UPDATE sessions
          SET last_activity_at = coalesce(
            (
              SELECT max(coalesce(turns.ended_at, turns.started_at))
              FROM session_turns turns
              WHERE turns.session_key = OLD.session_key
            ),
            CASE
              WHEN sessions.file_mtime_ms > 0 THEN CAST(sessions.file_mtime_ms AS INTEGER)
              ELSE sessions.started_at
            END,
            sessions.started_at
          )
          WHERE session_key = OLD.session_key;
        END`,
      `CREATE TRIGGER turn_messages_summary_ai
        AFTER INSERT ON turn_messages
        BEGIN
          UPDATE session_turns
          SET message_count = message_count + 1
          WHERE id = NEW.turn_id;
        END`,
      `CREATE TRIGGER turn_messages_summary_ad
        AFTER DELETE ON turn_messages
        BEGIN
          UPDATE session_turns
          SET message_count = max(0, message_count - 1)
          WHERE id = OLD.turn_id;
        END`,
      `CREATE TRIGGER trace_spans_summary_ai
        AFTER INSERT ON trace_spans
        WHEN NEW.kind = 'tool'
          OR (NEW.kind = 'event' AND instr(NEW.attributes, 'codex.collaboration.message') > 0)
        BEGIN
          UPDATE session_turns
          SET
            span_count = span_count + CASE WHEN NEW.kind = 'tool' THEN 1 ELSE 0 END,
            agent_triggered = CASE
              WHEN agent_triggered = 1 THEN 1
              WHEN NEW.kind = 'event'
                AND json_extract(NEW.attributes, '$.collaboration') IS NOT NULL
                AND json_extract(NEW.attributes, '$.eventType') = 'codex.collaboration.message'
                AND json_extract(NEW.attributes, '$.collaboration.triggerTurn') IN (1, 'true')
              THEN 1
              ELSE 0
            END,
            subagent_execution_start = CASE
              WHEN subagent_execution_start = 1 THEN 1
              WHEN NEW.kind = 'event'
                AND json_extract(NEW.attributes, '$.collaboration') IS NOT NULL
                AND json_extract(NEW.attributes, '$.eventType') = 'codex.collaboration.message'
                AND json_extract(NEW.attributes, '$.collaboration.direction') = 'incoming'
                AND json_extract(NEW.attributes, '$.collaboration.triggerTurn') IN (1, 'true')
                AND json_extract(NEW.attributes, '$.collaboration.messageType') = 'new_task'
              THEN 1
              ELSE 0
            END
          WHERE id = NEW.turn_id;
        END`,
      `CREATE TRIGGER trace_spans_summary_ad
        AFTER DELETE ON trace_spans
        WHEN OLD.kind = 'tool'
          OR (OLD.kind = 'event' AND instr(OLD.attributes, 'codex.collaboration.message') > 0)
        BEGIN
          UPDATE session_turns
          SET
            span_count = (
              SELECT count(*)
              FROM trace_spans spans
              WHERE spans.turn_id = OLD.turn_id AND spans.kind = 'tool'
            ),
            agent_triggered = CASE WHEN EXISTS (
              SELECT 1
              FROM trace_spans trigger_spans
              WHERE trigger_spans.turn_id = OLD.turn_id
                AND trigger_spans.kind = 'event'
                AND instr(trigger_spans.attributes, 'codex.collaboration.message') > 0
                AND json_extract(trigger_spans.attributes, '$.collaboration') IS NOT NULL
                AND json_extract(trigger_spans.attributes, '$.eventType') = 'codex.collaboration.message'
                AND json_extract(trigger_spans.attributes, '$.collaboration.triggerTurn') IN (1, 'true')
            ) THEN 1 ELSE 0 END,
            subagent_execution_start = CASE WHEN EXISTS (
              SELECT 1
              FROM trace_spans new_task_spans
              WHERE new_task_spans.turn_id = OLD.turn_id
                AND new_task_spans.kind = 'event'
                AND instr(new_task_spans.attributes, 'codex.collaboration.message') > 0
                AND json_extract(new_task_spans.attributes, '$.collaboration') IS NOT NULL
                AND json_extract(new_task_spans.attributes, '$.eventType') = 'codex.collaboration.message'
                AND json_extract(new_task_spans.attributes, '$.collaboration.direction') = 'incoming'
                AND json_extract(new_task_spans.attributes, '$.collaboration.triggerTurn') IN (1, 'true')
                AND json_extract(new_task_spans.attributes, '$.collaboration.messageType') = 'new_task'
            ) THEN 1 ELSE 0 END
          WHERE id = OLD.turn_id;
        END`,
      `CREATE TRIGGER trace_spans_summary_au
        AFTER UPDATE OF kind, attributes, turn_id ON trace_spans
        BEGIN
          UPDATE session_turns
          SET
            span_count = (
              SELECT count(*)
              FROM trace_spans spans
              WHERE spans.turn_id = session_turns.id AND spans.kind = 'tool'
            ),
            agent_triggered = CASE WHEN EXISTS (
              SELECT 1
              FROM trace_spans trigger_spans
              WHERE trigger_spans.turn_id = session_turns.id
                AND trigger_spans.kind = 'event'
                AND instr(trigger_spans.attributes, 'codex.collaboration.message') > 0
                AND json_extract(trigger_spans.attributes, '$.collaboration') IS NOT NULL
                AND json_extract(trigger_spans.attributes, '$.eventType') = 'codex.collaboration.message'
                AND json_extract(trigger_spans.attributes, '$.collaboration.triggerTurn') IN (1, 'true')
            ) THEN 1 ELSE 0 END,
            subagent_execution_start = CASE WHEN EXISTS (
              SELECT 1
              FROM trace_spans new_task_spans
              WHERE new_task_spans.turn_id = session_turns.id
                AND new_task_spans.kind = 'event'
                AND instr(new_task_spans.attributes, 'codex.collaboration.message') > 0
                AND json_extract(new_task_spans.attributes, '$.collaboration') IS NOT NULL
                AND json_extract(new_task_spans.attributes, '$.eventType') = 'codex.collaboration.message'
                AND json_extract(new_task_spans.attributes, '$.collaboration.direction') = 'incoming'
                AND json_extract(new_task_spans.attributes, '$.collaboration.triggerTurn') IN (1, 'true')
                AND json_extract(new_task_spans.attributes, '$.collaboration.messageType') = 'new_task'
            ) THEN 1 ELSE 0 END
          WHERE id IN (OLD.turn_id, NEW.turn_id);
        END`,
      `CREATE INDEX IF NOT EXISTS sessions_catalog_activity_idx
        ON sessions (hidden, favorited DESC, last_activity_at DESC, session_key)
        WHERE team_snapshot_key IS NULL`,
      `CREATE INDEX IF NOT EXISTS sessions_env_project_activity_idx
        ON sessions (environment_id, project_path, last_activity_at DESC)
        WHERE team_snapshot_key IS NULL`,
      `CREATE INDEX IF NOT EXISTS runtime_invocations_initiator_idx
        ON runtime_invocations (initiator, surface)`,
    ],
  },
  {
    version: 20,
    name: "Reconcile preview workbench schema and add stats covering indexes",
    statements: [
      `CREATE INDEX IF NOT EXISTS codex_turn_window_idx ON session_raw_events (
        session_key, json_extract(payload, '$.sourceTurnId'), event_index DESC
      ) WHERE kind = 'trace' AND instr(payload, '"modelContextWindow"') > 0
        AND json_extract(payload, '$.eventType') = 'codex.turn.started'`,
      `CREATE TABLE IF NOT EXISTS question_embeddings (
        turn_id TEXT PRIMARY KEY REFERENCES session_turns(id) ON DELETE CASCADE,
        encoder TEXT NOT NULL,
        vector BLOB NOT NULL CHECK (length(vector) = 512),
        norm REAL NOT NULL CHECK (norm > 0)
      )`,
      `CREATE TRIGGER IF NOT EXISTS invalidate_question_embedding AFTER UPDATE OF user_text, synthetic ON session_turns
        WHEN NEW.user_text <> OLD.user_text OR NEW.synthetic <> OLD.synthetic BEGIN
          DELETE FROM question_embeddings WHERE turn_id = OLD.id;
        END`,
      `UPDATE sessions
        SET source = CASE source WHEN 'stepcode-claude' THEN 'claude-cli' ELSE 'codex-cli' END,
          content_indexed_mtime_ms = 0
        WHERE team_snapshot_key IS NULL AND source IN ('stepcode-claude', 'stepcode-codex')`,
      `CREATE INDEX IF NOT EXISTS session_turns_model_health_idx
        ON session_turns (synthetic, started_at, ended_at, session_key, duration_ms, status, error_count, span_count, models)
        WHERE synthetic = 0 AND models IS NOT NULL`,
      `CREATE INDEX IF NOT EXISTS sessions_recent_observability_idx
        ON sessions (is_subagent, hidden, coalesce(file_mtime_ms, started_at) DESC, turn_count, source, session_key, raw_id, started_at)
        WHERE team_snapshot_key IS NULL AND is_subagent = 0 AND hidden = 0 AND total_tokens > 0`,
      `CREATE INDEX IF NOT EXISTS sessions_subagent_parent_idx
        ON sessions (parent_session_id, source, session_key, total_tokens)
        WHERE team_snapshot_key IS NULL AND is_subagent = 1 AND parent_session_id IS NOT NULL`,
    ],
  },
  {
    version: 21,
    name: "Store tool payloads once and pack large ones",
    statements: [
      // The text repeated what trace_spans and session_raw_events hold and slowed every scan of Turn text.
      "ALTER TABLE session_turns DROP COLUMN tool_text",
      "ALTER TABLE trace_spans ADD COLUMN payload_summary TEXT",
      // Rows written earlier are packed in the background; packing here could outlast the startup deadline.
      `CREATE TABLE storage_compaction (
        step TEXT PRIMARY KEY,
        next_rowid INTEGER NOT NULL
      )`,
      `INSERT INTO storage_compaction (step, next_rowid)
        SELECT step, next_rowid FROM (
          SELECT 'trace_spans' AS step, (SELECT max(rowid) FROM trace_spans) AS next_rowid
          UNION ALL SELECT 'session_raw_events', (SELECT max(rowid) FROM session_raw_events)
          UNION ALL SELECT 'space', (SELECT 0 FROM session_turns LIMIT 1)
        ) WHERE next_rowid IS NOT NULL`,
    ],
  },
  {
    version: 22,
    name: "Index single Han characters and adjacent pairs in session turns",
    statements: [
      `CREATE VIRTUAL TABLE session_turns_han USING fts5(
        terms, content='', contentless_delete=1, detail=none, tokenize='ascii'
      )`,
      // Old writers must be able to invalidate postings without a connection-local tokenizer.
      "CREATE TABLE session_turns_han_pending (turn_rowid INTEGER PRIMARY KEY)",
      "INSERT INTO session_turns_han_pending SELECT rowid FROM session_turns",
      `CREATE TRIGGER session_turns_han_ai AFTER INSERT ON session_turns BEGIN
        INSERT INTO session_turns_han_pending VALUES (new.rowid);
      END`,
      `CREATE TRIGGER session_turns_han_ad AFTER DELETE ON session_turns BEGIN
        DELETE FROM session_turns_han WHERE rowid = old.rowid;
        DELETE FROM session_turns_han_pending WHERE turn_rowid = old.rowid;
      END`,
      `CREATE TRIGGER session_turns_han_au AFTER UPDATE ON session_turns
      WHEN old.rowid != new.rowid OR old.search_text != new.search_text BEGIN
        DELETE FROM session_turns_han WHERE rowid = old.rowid;
        DELETE FROM session_turns_han_pending WHERE turn_rowid = old.rowid;
        INSERT INTO session_turns_han_pending VALUES (new.rowid);
      END`,
    ],
  },
  {
    version: 23,
    name: "Record subagent conversations and prompt changes with model calls",
    statements: [
      "ALTER TABLE token_events ADD COLUMN conversation_id TEXT",
      "ALTER TABLE token_events ADD COLUMN context_change TEXT",
      // PI-Desktop is the only source that records them; read its local transcripts once more.
      `UPDATE sessions SET content_indexed_mtime_ms = 0
        WHERE source = 'pi-desktop' AND storage_environment_id = 'local' AND team_snapshot_key IS NULL`,
    ],
  },
  {
    version: 24,
    name: "Index failed tool calls and file reads",
    statements: [
      // The problem list needs a few of the tool calls; without these it reads the payload of every one.
      // Its queries name these indexes, so their conditions must stay equal to the ones used there.
      `CREATE INDEX trace_spans_failed_idx ON trace_spans (turn_id, span_index)
        WHERE kind = 'tool' AND (status = 'failed' OR substr(
          CASE WHEN payload_summary IS NULL THEN output ->> '$.text' ELSE payload_summary ->> '$.outputPreview' END, 1, 6) = 'Error:')`,
      `CREATE INDEX trace_spans_read_idx ON trace_spans (turn_id, span_index, length(input), length(output))
        WHERE kind = 'tool' AND status <> 'failed' AND lower(name) IN ('read', 'read_file', 'view_file')`,
    ],
  },
  {
    version: 25,
    name: "Reread PI-Desktop sessions for the prompt lines and tool calls behind each change",
    statements: [
      `UPDATE sessions SET content_indexed_mtime_ms = 0
        WHERE source = 'pi-desktop' AND storage_environment_id = 'local' AND team_snapshot_key IS NULL`,
    ],
  },
  {
    version: 26,
    name: "Index Skill use and drop the separate Skill usage scan",
    statements: [
      // Queries name these indexes, so their conditions must stay equal to the ones in the Skill repository.
      `CREATE INDEX trace_spans_skill_idx ON trace_spans (turn_id)
        WHERE kind = 'tool' AND status <> 'failed' AND (lower(name) IN ('skill', 'activate_skill') OR instr(
          CASE WHEN payload_summary IS NULL THEN input ELSE payload_summary ->> '$.inputPreview' END, 'SKILL.md') > 0)`,
      `CREATE INDEX session_turns_skill_idx ON session_turns (session_key, turn_index)
        WHERE substr(user_text, 1, 7) = '<skill>'`,
      "DROP TABLE skill_usage_events",
      "DROP TABLE skill_usage_sources",
    ],
  },
  {
    version: 27,
    name: "Index MCP calls",
    statements: [
      `CREATE INDEX trace_spans_mcp_idx ON trace_spans (turn_id)
        WHERE kind = 'tool' AND substr(name, 1, 4) = 'mcp_'`,
    ],
  },
  {
    version: 28,
    name: "Reread ZCode sessions for why their tool calls failed",
    statements: [
      `UPDATE sessions SET content_indexed_mtime_ms = 0
        WHERE source = 'zcode-cli' AND storage_environment_id = 'local' AND team_snapshot_key IS NULL`,
    ],
  },
  {
    version: 29,
    name: "Reread Pi and OMP sessions for interrupted turns and form questions",
    statements: [
      `UPDATE sessions SET content_indexed_mtime_ms = 0
        WHERE source IN ('pi-cli', 'omp-cli') AND storage_environment_id = 'local' AND team_snapshot_key IS NULL`,
    ],
  },
  {
    version: 30,
    name: "Reread compacted Codex rollouts for tokens",
    statements: [
      `UPDATE sessions SET content_indexed_mtime_ms = 0
        WHERE source IN ('codex-cli', 'codex-app') AND total_tokens = 0
          AND storage_environment_id = 'local' AND team_snapshot_key IS NULL`,
    ],
  },
  {
    version: 31,
    name: "Reread Antigravity sessions whose project_path pointed at a transcript file",
    statements: [
      `UPDATE sessions SET content_indexed_mtime_ms = 0
        WHERE source IN ('antigravity', 'antigravity-cli') AND project_path LIKE '%transcript%.jsonl'
          AND storage_environment_id = 'local' AND team_snapshot_key IS NULL`,
    ],
  },
  {
    version: 32,
    name: "Index single-turn prompt templates for recurring automation detection",
    statements: [
      `CREATE INDEX IF NOT EXISTS sessions_recurring_auto_idx
        ON sessions (
          environment_id,
          project_path,
          substr(ltrim(first_question, char(32, 9, 10, 13)), 1, 96),
          started_at
        )
        WHERE team_snapshot_key IS NULL AND hidden = 0 AND is_subagent = 0 AND turn_count <= 1`,
    ],
  },
];
