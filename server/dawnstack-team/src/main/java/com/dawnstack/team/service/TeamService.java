package com.dawnstack.team.service;

import com.baomidou.mybatisplus.core.conditions.query.LambdaQueryWrapper;
import com.dawnstack.common.exception.ApiException;
import com.dawnstack.team.dto.TeamDtos.AddMemberRequest;
import com.dawnstack.team.dto.TeamDtos.InviteView;
import com.dawnstack.team.dto.TeamDtos.MemberView;
import com.dawnstack.team.dto.TeamDtos.TeamDetail;
import com.dawnstack.team.dto.TeamDtos.TeamView;
import com.dawnstack.team.dto.TeamDtos.UserInfo;
import com.dawnstack.team.entity.Team;
import com.dawnstack.team.entity.TeamInvite;
import com.dawnstack.team.entity.TeamMember;
import com.dawnstack.team.mapper.TeamInviteMapper;
import com.dawnstack.team.mapper.TeamMapper;
import com.dawnstack.team.mapper.TeamMemberMapper;
import com.dawnstack.team.mapper.UserLookupMapper;
import org.springframework.stereotype.Service;
import org.springframework.transaction.annotation.Transactional;

import java.security.SecureRandom;
import java.time.OffsetDateTime;
import java.util.ArrayList;
import java.util.List;
import java.util.Set;

@Service
public class TeamService {

    public static final String ROLE_OWNER = "OWNER";
    public static final String ROLE_ADMIN = "ADMIN";
    public static final String ROLE_MEMBER = "MEMBER";
    private static final Set<String> ROLES = Set.of(ROLE_OWNER, ROLE_ADMIN, ROLE_MEMBER);
    public static final String KB_POLICY_ALL = "ALL";
    public static final String KB_POLICY_ADMIN_CREATOR = "ADMIN_CREATOR";
    private static final Set<String> KB_POLICIES = Set.of(KB_POLICY_ALL, KB_POLICY_ADMIN_CREATOR);

    private final TeamMapper teamMapper;
    private final TeamMemberMapper memberMapper;
    private final TeamInviteMapper inviteMapper;
    private final UserLookupMapper userLookupMapper;
    private final AuditService auditService;
    private final SecureRandom random = new SecureRandom();

    public TeamService(TeamMapper teamMapper, TeamMemberMapper memberMapper, TeamInviteMapper inviteMapper,
                       UserLookupMapper userLookupMapper, AuditService auditService) {
        this.teamMapper = teamMapper;
        this.memberMapper = memberMapper;
        this.inviteMapper = inviteMapper;
        this.userLookupMapper = userLookupMapper;
        this.auditService = auditService;
    }

    public List<TeamView> listMyTeams(Long userId) {
        List<TeamMember> memberships = memberMapper.selectList(
                new LambdaQueryWrapper<TeamMember>().eq(TeamMember::getUserId, userId).orderByAsc(TeamMember::getTeamId));
        List<TeamView> result = new ArrayList<>();
        for (TeamMember m : memberships) {
            Team team = teamMapper.selectById(m.getTeamId());
            if (team == null) continue;
            long count = memberMapper.selectCount(new LambdaQueryWrapper<TeamMember>().eq(TeamMember::getTeamId, team.getId()));
            result.add(new TeamView(team.getId(), team.getName(), team.getOwnerId(), m.getRole(), count, policyOf(team)));
        }
        return result;
    }

    @Transactional
    public TeamView createTeam(Long userId, String name) {
        Team team = new Team();
        team.setName(name.trim());
        team.setOwnerId(userId);
        team.setKbEditPolicy(KB_POLICY_ALL);
        team.setCreatedAt(OffsetDateTime.now());
        teamMapper.insert(team);
        TeamMember owner = new TeamMember();
        owner.setTeamId(team.getId());
        owner.setUserId(userId);
        owner.setRole(ROLE_OWNER);
        owner.setJoinedAt(OffsetDateTime.now());
        memberMapper.insert(owner);
        auditService.record(team.getId(), userId, "TEAM_CREATE", "team", String.valueOf(team.getId()), "创建团队：" + team.getName());
        return new TeamView(team.getId(), team.getName(), team.getOwnerId(), ROLE_OWNER, 1, KB_POLICY_ALL);
    }

    public TeamMember requireMember(Long teamId, Long userId) {
        Team team = teamMapper.selectById(teamId);
        if (team == null) throw ApiException.notFound("团队不存在");
        TeamMember member = memberMapper.selectOne(new LambdaQueryWrapper<TeamMember>()
                .eq(TeamMember::getTeamId, teamId).eq(TeamMember::getUserId, userId));
        if (member == null) throw ApiException.forbidden("非该团队成员");
        return member;
    }

    public TeamMember requireAdmin(Long teamId, Long userId) {
        TeamMember member = requireMember(teamId, userId);
        if (!ROLE_OWNER.equals(member.getRole()) && !ROLE_ADMIN.equals(member.getRole())) {
            throw ApiException.forbidden("需要团队管理员权限");
        }
        return member;
    }

    public TeamDetail getTeam(Long teamId, Long userId) {
        TeamMember m = requireMember(teamId, userId);
        Team team = teamMapper.selectById(teamId);
        return new TeamDetail(team.getId(), team.getName(), team.getOwnerId(), m.getRole(), policyOf(team));
    }

    public List<MemberView> listMembers(Long teamId, Long userId) {
        requireMember(teamId, userId);
        List<TeamMember> members = memberMapper.selectList(new LambdaQueryWrapper<TeamMember>()
                .eq(TeamMember::getTeamId, teamId).orderByAsc(TeamMember::getJoinedAt));
        List<MemberView> result = new ArrayList<>();
        for (TeamMember m : members) {
            UserInfo u = userLookupMapper.findById(m.getUserId());
            result.add(new MemberView(m.getUserId(), u == null ? "?" : u.getUsername(),
                    u == null ? "未知用户" : u.getDisplayName(), m.getRole(), m.getJoinedAt()));
        }
        return result;
    }

    @Transactional
    public MemberView addMember(Long teamId, Long actorId, AddMemberRequest req) {
        requireAdmin(teamId, actorId);
        String role = normalizeRole(req.role(), ROLE_MEMBER);
        if (ROLE_OWNER.equals(role)) throw ApiException.badRequest("不能通过添加成员设置 OWNER");
        UserInfo user = userLookupMapper.findByUsername(req.username().trim());
        if (user == null) throw ApiException.notFound("用户不存在：" + req.username());
        Long exists = memberMapper.selectCount(new LambdaQueryWrapper<TeamMember>()
                .eq(TeamMember::getTeamId, teamId).eq(TeamMember::getUserId, user.getId()));
        if (exists != null && exists > 0) throw ApiException.conflict("该用户已是团队成员");
        TeamMember m = new TeamMember();
        m.setTeamId(teamId);
        m.setUserId(user.getId());
        m.setRole(role);
        m.setJoinedAt(OffsetDateTime.now());
        memberMapper.insert(m);
        auditService.record(teamId, actorId, "MEMBER_ADD", "user", String.valueOf(user.getId()), "添加成员 " + user.getUsername() + " 角色 " + role);
        return new MemberView(user.getId(), user.getUsername(), user.getDisplayName(), role, m.getJoinedAt());
    }

    @Transactional
    public void removeMember(Long teamId, Long actorId, Long targetUserId) {
        TeamMember actor = requireMember(teamId, actorId);
        boolean self = actorId.equals(targetUserId);
        if (!self && !ROLE_OWNER.equals(actor.getRole()) && !ROLE_ADMIN.equals(actor.getRole())) {
            throw ApiException.forbidden("需要团队管理员权限");
        }
        TeamMember target = memberMapper.selectOne(new LambdaQueryWrapper<TeamMember>()
                .eq(TeamMember::getTeamId, teamId).eq(TeamMember::getUserId, targetUserId));
        if (target == null) throw ApiException.notFound("成员不存在");
        if (ROLE_OWNER.equals(target.getRole())) throw ApiException.forbidden("不能移除团队所有者");
        memberMapper.deleteById(target.getId());
        auditService.record(teamId, actorId, "MEMBER_REMOVE", "user", String.valueOf(targetUserId), self ? "成员主动退出团队" : "移除团队成员");
    }

    @Transactional
    public InviteView createInvite(Long teamId, Long actorId, String role, int ttlHours) {
        requireAdmin(teamId, actorId);
        String r = normalizeRole(role, ROLE_MEMBER);
        if (ROLE_OWNER.equals(r)) throw ApiException.badRequest("邀请角色不能为 OWNER");
        TeamInvite invite = new TeamInvite();
        invite.setTeamId(teamId);
        invite.setCode(randomCode());
        invite.setRole(r);
        invite.setCreatedBy(actorId);
        invite.setExpiresAt(OffsetDateTime.now().plusHours(Math.max(1, Math.min(168, ttlHours))));
        invite.setCreatedAt(OffsetDateTime.now());
        inviteMapper.insert(invite);
        auditService.record(teamId, actorId, "INVITE_CREATE", "invite", invite.getCode(), "创建邀请码，角色 " + r);
        return new InviteView(invite.getId(), invite.getCode(), teamId, r, invite.getExpiresAt());
    }

    @Transactional
    public TeamView acceptInvite(String code, Long userId) {
        TeamInvite invite = inviteMapper.selectOne(new LambdaQueryWrapper<TeamInvite>().eq(TeamInvite::getCode, code));
        if (invite == null) throw ApiException.notFound("邀请码不存在");
        if (invite.getUsedBy() != null) throw ApiException.conflict("邀请码已被使用");
        if (invite.getExpiresAt().isBefore(OffsetDateTime.now())) throw ApiException.badRequest("邀请码已过期");
        Long exists = memberMapper.selectCount(new LambdaQueryWrapper<TeamMember>()
                .eq(TeamMember::getTeamId, invite.getTeamId()).eq(TeamMember::getUserId, userId));
        if (exists == null || exists == 0) {
            TeamMember m = new TeamMember();
            m.setTeamId(invite.getTeamId());
            m.setUserId(userId);
            m.setRole(invite.getRole());
            m.setJoinedAt(OffsetDateTime.now());
            memberMapper.insert(m);
        }
        invite.setUsedBy(userId);
        invite.setUsedAt(OffsetDateTime.now());
        inviteMapper.updateById(invite);
        Team team = teamMapper.selectById(invite.getTeamId());
        long count = memberMapper.selectCount(new LambdaQueryWrapper<TeamMember>().eq(TeamMember::getTeamId, team.getId()));
        auditService.record(invite.getTeamId(), userId, "INVITE_ACCEPT", "invite", code, "通过邀请码加入团队，角色 " + invite.getRole());
        return new TeamView(team.getId(), team.getName(), team.getOwnerId(), invite.getRole(), count, policyOf(team));
    }

    /** 更新团队知识库编辑策略（仅 OWNER/ADMIN） */
    @Transactional
    public TeamDetail updateKbPolicy(Long teamId, Long actorId, String policy) {
        requireAdmin(teamId, actorId);
        String p = policy == null ? "" : policy.trim().toUpperCase();
        if (!KB_POLICIES.contains(p)) throw ApiException.badRequest("无效的知识库权限策略：" + policy);
        Team team = teamMapper.selectById(teamId);
        team.setKbEditPolicy(p);
        teamMapper.updateById(team);
        auditService.record(teamId, actorId, "KB_POLICY_UPDATE", "team", String.valueOf(teamId),
                KB_POLICY_ADMIN_CREATOR.equals(p) ? "知识库编辑权限设为：仅管理员创建、创建者与管理员可编辑" : "知识库编辑权限设为：所有成员可编辑");
        return getTeam(teamId, actorId);
    }

    public static String policyOf(Team team) {
        if (team == null || team.getKbEditPolicy() == null || team.getKbEditPolicy().isBlank()) return KB_POLICY_ALL;
        return team.getKbEditPolicy();
    }

    private static String normalizeRole(String role, String fallback) {
        if (role == null || role.isBlank()) return fallback;
        String r = role.trim().toUpperCase();
        if (!ROLES.contains(r)) throw ApiException.badRequest("无效角色：" + role);
        return r;
    }

    private String randomCode() {
        String alphabet = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789";
        StringBuilder sb = new StringBuilder();
        for (int i = 0; i < 8; i++) sb.append(alphabet.charAt(random.nextInt(alphabet.length())));
        return sb.toString();
    }
}
