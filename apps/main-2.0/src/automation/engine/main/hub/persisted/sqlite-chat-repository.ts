import type { SqliteQueryable } from "../../../../../core/sqlite/database";
import {
  sqliteJson,
  sqliteJsonParameter,
  sqliteRecord,
  sqliteTime,
} from "../../../../../core/sqlite/values";
import {
  asArray,
  asNumber,
  asOptionalString,
  asRecord,
  asString,
  optional,
  type RecordValue,
} from "./persisted-values";

export class SqliteChatRepository {
  load(database: SqliteQueryable): Pick<RecordValue, "sessions" | "messages" | "events"> {
    const chatRows = database.all("SELECT * FROM automation_chats ORDER BY created_at, id");
    const runtimeRows = database.all("SELECT * FROM runtime_sessions ORDER BY created_at, id");
    const messageRows = database.all(
      "SELECT * FROM automation_chat_messages ORDER BY chat_id, sequence",
    );
    const eventRows = database.all(
      "SELECT * FROM automation_chat_events ORDER BY chat_id, message_id, sequence",
    );
    const runtimeByChat = new Map(
      runtimeRows.map((value) => {
        const row = asRecord(value);
        return [asString(row.chat_id), row] as const;
      }),
    );

    return {
      sessions: chatRows.map((value) => {
        const row = asRecord(value);
        const chat: RecordValue = {
          id: row.id,
          title: row.title,
          configuredAgentId: row.configured_agent_id,
          modelId: row.model_id,
          createdAt: sqliteTime(row.created_at),
          updatedAt: sqliteTime(row.updated_at),
        };
        optional(chat, "channelId", row.channel_id);
        optional(chat, "lastError", row.last_error);
        const runtime = runtimeByChat.get(asString(row.id));
        if (runtime?.runtime_state !== null && runtime?.runtime_state !== undefined) {
          chat.runtimeState = sqliteJson(runtime.runtime_state);
        }
        if (runtime?.conversation !== null && runtime?.conversation !== undefined) {
          chat.runtimeConversation = sqliteJson(runtime.conversation);
        }
        return chat;
      }),
      messages: messageRows.map((value) => {
        const row = asRecord(value);
        return {
          id: row.id,
          chatId: row.chat_id,
          role: row.role,
          content: row.content,
          timestamp: sqliteTime(row.created_at),
          ...(Boolean(row.is_local) ? { local: true } : {}),
        };
      }),
      events: eventRows.map((value) => {
        const row = asRecord(value);
        const event: RecordValue = {
          id: row.id,
          chatId: row.chat_id,
          messageId: row.message_id,
          type: row.type,
          content: row.content,
          timestamp: sqliteTime(row.created_at),
        };
        optional(event, "agentId", row.agent_id);
        optional(event, "name", row.name);
        optional(event, "fromAgentId", row.from_agent_id);
        optional(event, "toAgentId", row.to_agent_id);
        optional(event, "requestId", row.request_id);
        optional(event, "requestState", row.request_state);
        optional(event, "decision", row.decision);
        if (row.metadata !== null && row.metadata !== undefined) {
          event.metadata = sqliteRecord(row.metadata);
        }
        return event;
      }),
    };
  }

  replace(database: SqliteQueryable, payload: RecordValue): void {
    const sessions = asArray(payload.sessions);
    const chatIds = new Set(sessions.map((chat) => asString(chat.id)));

    // Remove only deleted chats instead of wiping and re-inserting unchanged history on every streaming persist.
    const existingChats = database.all<{ id: string }>("SELECT id FROM automation_chats");
    for (const row of existingChats) {
      if (!chatIds.has(row.id)) {
        database.run("DELETE FROM automation_chats WHERE id = ?", row.id);
      }
    }

    for (const chat of sessions) {
      const chatId = asString(chat.id);
      database.run(
        `INSERT INTO automation_chats (
          id, title, configured_agent_id, model_id, channel_id, last_error,
          created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(id) DO UPDATE SET
          title = excluded.title,
          configured_agent_id = excluded.configured_agent_id,
          model_id = excluded.model_id,
          channel_id = excluded.channel_id,
          last_error = excluded.last_error,
          created_at = excluded.created_at,
          updated_at = excluded.updated_at
        WHERE automation_chats.title IS NOT excluded.title
          OR automation_chats.configured_agent_id IS NOT excluded.configured_agent_id
          OR automation_chats.model_id IS NOT excluded.model_id
          OR automation_chats.channel_id IS NOT excluded.channel_id
          OR automation_chats.last_error IS NOT excluded.last_error
          OR automation_chats.created_at IS NOT excluded.created_at
          OR automation_chats.updated_at IS NOT excluded.updated_at`,
        chatId,
        asString(chat.title),
        asString(chat.configuredAgentId),
        asOptionalString(chat.modelId) ?? null,
        asOptionalString(chat.channelId) ?? null,
        asOptionalString(chat.lastError) ?? null,
        Math.floor(asNumber(chat.createdAt)),
        Math.floor(asNumber(chat.updatedAt)),
      );
      if (chat.runtimeState !== undefined || chat.runtimeConversation !== undefined) {
        const conversation = asRecord(chat.runtimeConversation);
        const runtimeState = asRecord(chat.runtimeState);
        database.run(
          `INSERT INTO runtime_sessions (
            id, chat_id, runtime_id, state, provider_session_id, runtime_state,
            conversation, created_at, updated_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
          ON CONFLICT(id) DO UPDATE SET
            runtime_id = excluded.runtime_id,
            state = excluded.state,
            provider_session_id = excluded.provider_session_id,
            runtime_state = excluded.runtime_state,
            conversation = excluded.conversation,
            created_at = excluded.created_at,
            updated_at = excluded.updated_at
          WHERE runtime_sessions.runtime_id IS NOT excluded.runtime_id
            OR runtime_sessions.state IS NOT excluded.state
            OR runtime_sessions.provider_session_id IS NOT excluded.provider_session_id
            OR runtime_sessions.runtime_state IS NOT excluded.runtime_state
            OR runtime_sessions.conversation IS NOT excluded.conversation
            OR runtime_sessions.created_at IS NOT excluded.created_at
            OR runtime_sessions.updated_at IS NOT excluded.updated_at`,
          `${chatId}:runtime`,
          chatId,
          asOptionalString(conversation.runtimeId) ?? null,
          asOptionalString(runtimeState.state) ?? null,
          asOptionalString(conversation.sessionId) ?? null,
          sqliteJsonParameter(chat.runtimeState),
          sqliteJsonParameter(chat.runtimeConversation),
          Math.floor(asNumber(chat.createdAt)),
          Math.floor(asNumber(chat.updatedAt)),
        );
      } else {
        database.run("DELETE FROM runtime_sessions WHERE id = ?", `${chatId}:runtime`);
      }
    }

    const incomingMessages = asArray(payload.messages).filter((message) => chatIds.has(asString(message.chatId)));
    const incomingMessageIds = new Set(incomingMessages.map((message) => asString(message.id)));
    const existingMessages = database.all<{ id: string }>("SELECT id FROM automation_chat_messages");
    for (const row of existingMessages) {
      if (!incomingMessageIds.has(row.id)) {
        database.run("DELETE FROM automation_chat_messages WHERE id = ?", row.id);
      }
    }

    const messageSequence = new Map<string, number>();
    for (const message of incomingMessages) {
      const chatId = asString(message.chatId);
      const sequence = messageSequence.get(chatId) ?? 0;
      messageSequence.set(chatId, sequence + 1);
      database.run(
        `INSERT INTO automation_chat_messages (
          id, chat_id, role, content, is_local, sequence, created_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(id) DO UPDATE SET
          chat_id = excluded.chat_id,
          role = excluded.role,
          content = excluded.content,
          is_local = excluded.is_local,
          sequence = excluded.sequence,
          created_at = excluded.created_at
        WHERE automation_chat_messages.chat_id IS NOT excluded.chat_id
          OR automation_chat_messages.role IS NOT excluded.role
          OR automation_chat_messages.content IS NOT excluded.content
          OR automation_chat_messages.is_local IS NOT excluded.is_local
          OR automation_chat_messages.sequence IS NOT excluded.sequence
          OR automation_chat_messages.created_at IS NOT excluded.created_at`,
        asString(message.id),
        chatId,
        asString(message.role),
        asString(message.content),
        message.local === true ? 1 : 0,
        sequence,
        Math.floor(asNumber(message.timestamp)),
      );
    }

    const incomingEvents = asArray(payload.events).filter((event) => chatIds.has(asString(event.chatId)));
    const incomingEventIds = new Set(incomingEvents.map((event) => asString(event.id)));
    const existingEvents = database.all<{ id: string }>("SELECT id FROM automation_chat_events");
    for (const row of existingEvents) {
      if (!incomingEventIds.has(row.id)) {
        database.run("DELETE FROM automation_chat_events WHERE id = ?", row.id);
      }
    }

    const eventSequence = new Map<string, number>();
    for (const event of incomingEvents) {
      const chatId = asString(event.chatId);
      const messageId = asString(event.messageId);
      const sequence = eventSequence.get(messageId) ?? 0;
      eventSequence.set(messageId, sequence + 1);
      database.run(
        `INSERT INTO automation_chat_events (
          id, chat_id, message_id, type, content, agent_id, name,
          from_agent_id, to_agent_id, request_id, request_state, decision,
          metadata, sequence, created_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(id) DO UPDATE SET
          chat_id = excluded.chat_id,
          message_id = excluded.message_id,
          type = excluded.type,
          content = excluded.content,
          agent_id = excluded.agent_id,
          name = excluded.name,
          from_agent_id = excluded.from_agent_id,
          to_agent_id = excluded.to_agent_id,
          request_id = excluded.request_id,
          request_state = excluded.request_state,
          decision = excluded.decision,
          metadata = excluded.metadata,
          sequence = excluded.sequence,
          created_at = excluded.created_at
        WHERE automation_chat_events.chat_id IS NOT excluded.chat_id
          OR automation_chat_events.message_id IS NOT excluded.message_id
          OR automation_chat_events.type IS NOT excluded.type
          OR automation_chat_events.content IS NOT excluded.content
          OR automation_chat_events.agent_id IS NOT excluded.agent_id
          OR automation_chat_events.name IS NOT excluded.name
          OR automation_chat_events.from_agent_id IS NOT excluded.from_agent_id
          OR automation_chat_events.to_agent_id IS NOT excluded.to_agent_id
          OR automation_chat_events.request_id IS NOT excluded.request_id
          OR automation_chat_events.request_state IS NOT excluded.request_state
          OR automation_chat_events.decision IS NOT excluded.decision
          OR automation_chat_events.metadata IS NOT excluded.metadata
          OR automation_chat_events.sequence IS NOT excluded.sequence
          OR automation_chat_events.created_at IS NOT excluded.created_at`,
        asString(event.id),
        chatId,
        messageId,
        asString(event.type),
        asString(event.content),
        asOptionalString(event.agentId) ?? null,
        asOptionalString(event.name) ?? null,
        asOptionalString(event.fromAgentId) ?? null,
        asOptionalString(event.toAgentId) ?? null,
        asOptionalString(event.requestId) ?? null,
        asOptionalString(event.requestState) ?? null,
        asOptionalString(event.decision) ?? null,
        sqliteJsonParameter(event.metadata),
        sequence,
        Math.floor(asNumber(event.timestamp)),
      );
    }
  }
}
