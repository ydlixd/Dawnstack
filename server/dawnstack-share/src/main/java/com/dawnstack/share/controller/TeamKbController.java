package com.dawnstack.share.controller;

import com.dawnstack.common.model.Result;
import com.dawnstack.common.security.CurrentUser;
import com.dawnstack.share.dto.TeamKbDtos.SaveKbDocRequest;
import com.dawnstack.share.dto.TeamKbDtos.TeamKbDocView;
import com.dawnstack.share.dto.TeamKbDtos.TeamKbSearchView;
import com.dawnstack.share.dto.TeamKbDtos.TeamKbVersionDetail;
import com.dawnstack.share.dto.TeamKbDtos.TeamKbVersionView;
import com.dawnstack.share.service.TeamKbService;
import com.dawnstack.team.dto.TeamDtos.TeamDetail;
import com.dawnstack.team.dto.TeamDtos.UpdateKbPolicyRequest;
import com.dawnstack.team.service.TeamService;
import jakarta.validation.Valid;
import org.springframework.web.bind.annotation.DeleteMapping;
import org.springframework.web.bind.annotation.GetMapping;
import org.springframework.web.bind.annotation.PathVariable;
import org.springframework.web.bind.annotation.PostMapping;
import org.springframework.web.bind.annotation.RequestBody;
import org.springframework.web.bind.annotation.RequestMapping;
import org.springframework.web.bind.annotation.RequestParam;
import org.springframework.web.bind.annotation.RestController;

import java.util.List;

@RestController
@RequestMapping("/api/v1")
public class TeamKbController {

    private final TeamKbService teamKbService;
    private final TeamService teamService;

    public TeamKbController(TeamKbService teamKbService, TeamService teamService) {
        this.teamKbService = teamKbService;
        this.teamService = teamService;
    }

    @org.springframework.web.bind.annotation.PutMapping("/teams/{teamId}/kb-policy")
    public Result<TeamDetail> updatePolicy(@PathVariable Long teamId, @Valid @RequestBody UpdateKbPolicyRequest req) {
        return Result.ok(teamService.updateKbPolicy(teamId, CurrentUser.id(), req.policy()));
    }

    @GetMapping("/teams/{teamId}/kb")
    public Result<List<TeamKbDocView>> list(@PathVariable Long teamId) {
        return Result.ok(teamKbService.list(teamId, CurrentUser.id()));
    }

    @PostMapping("/teams/{teamId}/kb")
    public Result<TeamKbDocView> save(@PathVariable Long teamId, @Valid @RequestBody SaveKbDocRequest req) {
        return Result.ok(teamKbService.save(teamId, CurrentUser.id(), req));
    }

    @GetMapping("/teams/{teamId}/kb/search")
    public Result<List<TeamKbSearchView>> search(@PathVariable Long teamId,
                                                 @RequestParam String q,
                                                 @RequestParam(defaultValue = "20") int limit) {
        return Result.ok(teamKbService.search(teamId, CurrentUser.id(), q, limit));
    }

    @GetMapping("/teams/{teamId}/kb/{docId}")
    public Result<TeamKbDocView> get(@PathVariable Long teamId, @PathVariable Long docId) {
        return Result.ok(teamKbService.get(teamId, docId, CurrentUser.id()));
    }

    @GetMapping("/teams/{teamId}/kb/{docId}/versions")
    public Result<List<TeamKbVersionView>> versions(@PathVariable Long teamId, @PathVariable Long docId) {
        return Result.ok(teamKbService.listVersions(teamId, docId, CurrentUser.id()));
    }

    @GetMapping("/teams/{teamId}/kb/{docId}/versions/{versionId}")
    public Result<TeamKbVersionDetail> version(@PathVariable Long teamId, @PathVariable Long docId, @PathVariable Long versionId) {
        return Result.ok(teamKbService.getVersion(teamId, docId, versionId, CurrentUser.id()));
    }

    @PostMapping("/teams/{teamId}/kb/{docId}/versions/{versionId}/restore")
    public Result<TeamKbDocView> restore(@PathVariable Long teamId, @PathVariable Long docId, @PathVariable Long versionId) {
        return Result.ok(teamKbService.restore(teamId, docId, versionId, CurrentUser.id()));
    }

    @DeleteMapping("/teams/{teamId}/kb/{docId}")
    public Result<Void> delete(@PathVariable Long teamId, @PathVariable Long docId) {
        teamKbService.delete(teamId, docId, CurrentUser.id());
        return Result.ok();
    }
}
