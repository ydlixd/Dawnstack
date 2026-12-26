package com.dawnstack.sync.dto;

import com.fasterxml.jackson.databind.JsonNode;
import jakarta.validation.constraints.NotBlank;
import jakarta.validation.constraints.NotEmpty;
import jakarta.validation.constraints.Size;

import java.util.List;

public final class SyncDtos {

    private SyncDtos() {
    }

    public record SyncItem(
            @NotBlank @Size(max = 64) String entityType,
            @NotBlank @Size(max = 200) String entityId,
            JsonNode payload,
            Long updatedAt,
            Boolean deleted) {
    }

    // add by ydlixd 2026-12-23: 安全修复 M4，限制单次推送条目数与字段长度（payload 大小在 SyncService 中校验）
    public record PushRequest(@NotBlank @Size(max = 128) String deviceId,
                              @NotEmpty @Size(max = 500) List<SyncItem> items) {
    }

    public record ConflictView(String entityType, String entityId, JsonNode serverPayload, Long serverUpdatedAt) {
    }

    public record PushResponse(long cursor, int accepted, List<ConflictView> conflicts) {
    }

    public record ChangeView(long cursor, String deviceId, String entityType, String entityId,
                             JsonNode payload, Long updatedAt, boolean deleted) {
    }

    public record PullResponse(long cursor, boolean hasMore, List<ChangeView> changes) {
    }
}
