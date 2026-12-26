package com.dawnstack.sync.service;

import com.baomidou.mybatisplus.core.conditions.query.LambdaQueryWrapper;
import com.fasterxml.jackson.databind.JsonNode;
import com.fasterxml.jackson.databind.ObjectMapper;
import com.dawnstack.common.exception.ApiException;
import com.dawnstack.sync.dto.SyncDtos.ChangeView;
import com.dawnstack.sync.dto.SyncDtos.ConflictView;
import com.dawnstack.sync.dto.SyncDtos.PullResponse;
import com.dawnstack.sync.dto.SyncDtos.PushRequest;
import com.dawnstack.sync.dto.SyncDtos.PushResponse;
import com.dawnstack.sync.dto.SyncDtos.SyncItem;
import com.dawnstack.sync.entity.SyncChange;
import com.dawnstack.sync.entity.SyncObject;
import com.dawnstack.sync.mapper.SyncChangeMapper;
import com.dawnstack.sync.mapper.SyncObjectMapper;
import org.springframework.stereotype.Service;
import org.springframework.transaction.annotation.Transactional;

import java.time.OffsetDateTime;
import java.util.ArrayList;
import java.util.List;

@Service
public class SyncService {

    private static final int MAX_PULL = 500;
    /** 单条同步 payload 最大字符数（安全修复 M4：防止超大 payload 撑爆数据库/内存） */
    private static final int MAX_PAYLOAD_CHARS = 1024 * 1024;

    private final SyncChangeMapper changeMapper;
    private final SyncObjectMapper objectMapper;
    private final ObjectMapper json;

    public SyncService(SyncChangeMapper changeMapper, SyncObjectMapper objectMapper, ObjectMapper json) {
        this.changeMapper = changeMapper;
        this.objectMapper = objectMapper;
        this.json = json;
    }

    @Transactional
    public PushResponse push(Long userId, PushRequest req) {
        List<ConflictView> conflicts = new ArrayList<>();
        for (SyncItem item : req.items()) {
            pushItem(userId, req.deviceId(), item, conflicts);
        }
        int accepted = req.items().size() - conflicts.size();
        long cursor = latestCursor(userId);
        return new PushResponse(cursor, accepted, conflicts);
    }

    private void pushItem(Long userId, String deviceId, SyncItem item, List<ConflictView> conflicts) {
        long clientTs = item.updatedAt() == null ? System.currentTimeMillis() : item.updatedAt();
        SyncObject existing = findObject(userId, item.entityType(), item.entityId());
        if (existing != null && existing.getClientUpdatedAt() != null && existing.getClientUpdatedAt() > clientTs) {
            conflicts.add(new ConflictView(item.entityType(), item.entityId(), readJson(existing.getPayload()), existing.getClientUpdatedAt()));
            return;
        }
        String payloadJson = writeJson(item.payload());
        if (payloadJson.length() > MAX_PAYLOAD_CHARS) throw ApiException.badRequest("单条同步 payload 过大");
        int deleted = Boolean.TRUE.equals(item.deleted()) ? 1 : 0;
        OffsetDateTime now = OffsetDateTime.now();
        if (existing == null) {
            SyncObject obj = new SyncObject();
            obj.setUserId(userId);
            obj.setEntityType(item.entityType());
            obj.setEntityId(item.entityId());
            obj.setPayload(payloadJson);
            obj.setClientUpdatedAt(clientTs);
            obj.setDeleted(deleted);
            obj.setUpdatedAt(now);
            objectMapper.insert(obj);
        } else {
            existing.setPayload(payloadJson);
            existing.setClientUpdatedAt(clientTs);
            existing.setDeleted(deleted);
            existing.setUpdatedAt(now);
            objectMapper.updateById(existing);
        }
        SyncChange change = new SyncChange();
        change.setUserId(userId);
        change.setDeviceId(deviceId);
        change.setEntityType(item.entityType());
        change.setEntityId(item.entityId());
        change.setPayload(payloadJson);
        change.setClientUpdatedAt(clientTs);
        change.setDeleted(deleted);
        change.setCreatedAt(now);
        changeMapper.insert(change);
    }

    public PullResponse pull(Long userId, long since) {
        List<SyncChange> rows = changeMapper.selectList(new LambdaQueryWrapper<SyncChange>()
                .eq(SyncChange::getUserId, userId)
                .gt(SyncChange::getId, since)
                .orderByAsc(SyncChange::getId)
                .last("LIMIT " + (MAX_PULL + 1)));
        boolean hasMore = rows.size() > MAX_PULL;
        if (hasMore) rows = rows.subList(0, MAX_PULL);
        List<ChangeView> changes = new ArrayList<>();
        long cursor = since;
        for (SyncChange c : rows) {
            cursor = Math.max(cursor, c.getId());
            changes.add(new ChangeView(c.getId(), c.getDeviceId(), c.getEntityType(), c.getEntityId(),
                    readJson(c.getPayload()), c.getClientUpdatedAt(), c.getDeleted() != null && c.getDeleted() == 1));
        }
        return new PullResponse(cursor, hasMore, changes);
    }

    private SyncObject findObject(Long userId, String entityType, String entityId) {
        return objectMapper.selectOne(new LambdaQueryWrapper<SyncObject>()
                .eq(SyncObject::getUserId, userId)
                .eq(SyncObject::getEntityType, entityType)
                .eq(SyncObject::getEntityId, entityId));
    }

    private long latestCursor(Long userId) {
        SyncChange last = changeMapper.selectOne(new LambdaQueryWrapper<SyncChange>()
                .eq(SyncChange::getUserId, userId)
                .orderByDesc(SyncChange::getId)
                .last("LIMIT 1"));
        return last == null ? 0 : last.getId();
    }

    private String writeJson(JsonNode node) {
        try {
            return json.writeValueAsString(node == null ? json.nullNode() : node);
        } catch (Exception e) {
            throw ApiException.badRequest("payload 不是合法 JSON");
        }
    }

    private JsonNode readJson(String text) {
        try {
            return text == null ? null : json.readTree(text);
        } catch (Exception e) {
            return null;
        }
    }
}
