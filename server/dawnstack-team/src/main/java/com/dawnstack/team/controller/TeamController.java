package com.dawnstack.team.controller;

import com.dawnstack.common.model.Result;
import com.dawnstack.common.security.CurrentUser;
import com.dawnstack.team.dto.TeamDtos.AddMemberRequest;
import com.dawnstack.team.dto.TeamDtos.CreateInviteRequest;
import com.dawnstack.team.dto.TeamDtos.CreateTeamRequest;
import com.dawnstack.team.dto.TeamDtos.InviteView;
import com.dawnstack.team.dto.TeamDtos.MemberView;
import com.dawnstack.team.dto.TeamDtos.TeamDetail;
import com.dawnstack.team.dto.TeamDtos.TeamView;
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
public class TeamController {

    private final TeamService teamService;

    public TeamController(TeamService teamService) {
        this.teamService = teamService;
    }

    @GetMapping("/teams")
    public Result<List<TeamView>> listMine() {
        return Result.ok(teamService.listMyTeams(CurrentUser.id()));
    }

    @PostMapping("/teams")
    public Result<TeamView> create(@Valid @RequestBody CreateTeamRequest req) {
        return Result.ok(teamService.createTeam(CurrentUser.id(), req.name()));
    }

    @GetMapping("/teams/{id}")
    public Result<TeamDetail> detail(@PathVariable Long id) {
        return Result.ok(teamService.getTeam(id, CurrentUser.id()));
    }

    @GetMapping("/teams/{id}/members")
    public Result<List<MemberView>> members(@PathVariable Long id) {
        return Result.ok(teamService.listMembers(id, CurrentUser.id()));
    }

    @PostMapping("/teams/{id}/members")
    public Result<MemberView> addMember(@PathVariable Long id, @Valid @RequestBody AddMemberRequest req) {
        return Result.ok(teamService.addMember(id, CurrentUser.id(), req));
    }

    @DeleteMapping("/teams/{id}/members/{userId}")
    public Result<Void> removeMember(@PathVariable Long id, @PathVariable Long userId) {
        teamService.removeMember(id, CurrentUser.id(), userId);
        return Result.ok();
    }

    @PostMapping("/teams/{id}/invites")
    public Result<InviteView> createInvite(@PathVariable Long id, @RequestBody(required = false) CreateInviteRequest req,
                                           @RequestParam(defaultValue = "24") int ttlHours) {
        String role = req == null ? null : req.role();
        return Result.ok(teamService.createInvite(id, CurrentUser.id(), role, ttlHours));
    }

    @PostMapping("/invites/{code}/accept")
    public Result<TeamView> acceptInvite(@PathVariable String code) {
        return Result.ok(teamService.acceptInvite(code, CurrentUser.id()));
    }
}
