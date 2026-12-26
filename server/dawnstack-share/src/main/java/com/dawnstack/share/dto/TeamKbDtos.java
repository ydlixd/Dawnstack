package com.dawnstack.share.dto;

import jakarta.validation.constraints.NotBlank;
import jakarta.validation.constraints.Size;

import java.time.OffsetDateTime;
import java.util.List;

public final class TeamKbDtos {

    private TeamKbDtos() {
    }

    public record SaveKbDocRequest(
            Long id,
            @NotBlank @Size(max = 200) String title,
            @NotBlank @Size(max = 2 * 1024 * 1024) String content,
            List<String> tags,
            @Size(max = 200) String note) {
    }

    public record TeamKbDocView(
            Long id, Long teamId, String title, String content, List<String> tags,
            Long createdBy, String createdByName, OffsetDateTime createdAt, OffsetDateTime updatedAt) {
    }

    public record TeamKbSearchView(Long id, String title, List<String> tags, String snippet, int score, OffsetDateTime updatedAt) {
    }

    public record TeamKbVersionView(Long id, Long docId, String title, List<String> tags, String contentPreview,
                                    Long savedBy, String savedByName, OffsetDateTime savedAt, String note) {
    }

    public record TeamKbVersionDetail(Long id, Long docId, String title, String content, List<String> tags,
                                      Long savedBy, String savedByName, OffsetDateTime savedAt, String note) {
    }
}
