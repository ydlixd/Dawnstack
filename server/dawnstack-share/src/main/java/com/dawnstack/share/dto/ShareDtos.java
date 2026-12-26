package com.dawnstack.share.dto;

import com.fasterxml.jackson.databind.JsonNode;
import jakarta.validation.constraints.NotBlank;
import jakarta.validation.constraints.Size;
import lombok.Data;

import java.time.OffsetDateTime;

public final class ShareDtos {

    private ShareDtos() {
    }

    public record ShareSessionRequest(
            @NotBlank @Size(max = 200) String sessionId,
            @NotBlank @Size(max = 200) String title,
            @NotBlank @Size(max = 64) String agentKey,
            JsonNode snapshot) {
    }

    public record SharedSessionView(
            Long id, Long teamId, String sessionId, String title, String agentKey,
            Long sharedBy, OffsetDateTime createdAt, OffsetDateTime updatedAt, JsonNode snapshot) {
    }

    public record CreateShareRequest(Long sharedSessionId, @Size(max = 64) String password, OffsetDateTime expiresAt) {
    }

    public record ShareLinkView(Long id, String token, Long sharedSessionId, OffsetDateTime expiresAt, OffsetDateTime createdAt) {
    }

    public record ShareContentView(String title, String agentKey, JsonNode snapshot, OffsetDateTime updatedAt, String sharedBy) {
    }

    public record AddCommentRequest(String messageId, @NotBlank @Size(max = 2000) String content) {
    }

    public record CommentView(Long id, Long sharedSessionId, String messageId, Long authorId, String authorName,
                              String content, OffsetDateTime createdAt) {
    }

    @Data
    public static class UserBrief {
        private Long id;
        private String username;
        private String displayName;
    }
}
