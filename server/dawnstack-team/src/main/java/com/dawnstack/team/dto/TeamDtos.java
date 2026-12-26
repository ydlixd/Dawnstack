package com.dawnstack.team.dto;

import jakarta.validation.constraints.NotBlank;
import jakarta.validation.constraints.Size;
import lombok.Data;

import java.time.OffsetDateTime;

public final class TeamDtos {

    private TeamDtos() {
    }

    public record CreateTeamRequest(@NotBlank @Size(max = 128) String name) {
    }

    public record AddMemberRequest(@NotBlank String username, String role) {
    }

    public record CreateInviteRequest(String role) {
    }

    public record TeamView(Long id, String name, Long ownerId, String role, long memberCount, String kbEditPolicy) {
    }

    public record MemberView(Long userId, String username, String displayName, String role, OffsetDateTime joinedAt) {
    }

    public record InviteView(Long id, String code, Long teamId, String role, OffsetDateTime expiresAt) {
    }

    public record TeamDetail(Long id, String name, Long ownerId, String role, String kbEditPolicy) {
    }

    public record UpdateKbPolicyRequest(@jakarta.validation.constraints.NotBlank String policy) {
    }

    public record AuditLogView(Long id, Long teamId, Long actorId, String actorName, String action,
                               String resourceType, String resourceId, String detail, String ip,
                               OffsetDateTime createdAt) {
    }

    @Data
    public static class UserInfo {
        private Long id;
        private String username;
        private String displayName;
    }
}
