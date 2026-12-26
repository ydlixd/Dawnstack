package com.dawnstack.team.controller;

import com.dawnstack.common.model.Result;
import com.dawnstack.common.security.CurrentUser;
import com.dawnstack.team.dto.TeamDtos.AuditLogView;
import com.dawnstack.team.service.AuditService;
import com.dawnstack.team.service.TeamService;
import org.springframework.web.bind.annotation.GetMapping;
import org.springframework.web.bind.annotation.PathVariable;
import org.springframework.web.bind.annotation.RequestMapping;
import org.springframework.web.bind.annotation.RequestParam;
import org.springframework.web.bind.annotation.RestController;

import java.util.List;

@RestController
@RequestMapping("/api/v1")
public class AuditController {

    private final AuditService auditService;
    private final TeamService teamService;

    public AuditController(AuditService auditService, TeamService teamService) {
        this.auditService = auditService;
        this.teamService = teamService;
    }

    /** 团队审计日志查询：仅 OWNER/ADMIN 可见；可按 action 过滤（如 SHARE_ACCESS / MEMBER_ADD） */
    @GetMapping("/teams/{teamId}/audit")
    public Result<List<AuditLogView>> list(@PathVariable Long teamId,
                                           @RequestParam(defaultValue = "50") int limit,
                                           @RequestParam(required = false) String action) {
        teamService.requireAdmin(teamId, CurrentUser.id());
        return Result.ok(auditService.list(teamId, limit, action));
    }
}
