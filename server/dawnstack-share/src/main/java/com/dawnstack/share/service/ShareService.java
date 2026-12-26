package com.dawnstack.share.service;

import com.baomidou.mybatisplus.core.conditions.query.LambdaQueryWrapper;
import com.fasterxml.jackson.databind.JsonNode;
import com.fasterxml.jackson.databind.ObjectMapper;
import com.dawnstack.common.exception.ApiException;
import com.dawnstack.realtime.RealtimeService;
import com.dawnstack.share.dto.ShareDtos.AddCommentRequest;
import com.dawnstack.share.dto.ShareDtos.CommentView;
import com.dawnstack.share.dto.ShareDtos.CreateShareRequest;
import com.dawnstack.share.dto.ShareDtos.ShareContentView;
import com.dawnstack.share.dto.ShareDtos.ShareLinkView;
import com.dawnstack.share.dto.ShareDtos.ShareSessionRequest;
import com.dawnstack.share.dto.ShareDtos.SharedSessionView;
import com.dawnstack.share.entity.Comment;
import com.dawnstack.share.entity.ShareAccess;
import com.dawnstack.share.entity.ShareLink;
import com.dawnstack.share.entity.SharedSession;
import com.dawnstack.share.mapper.CommentMapper;
import com.dawnstack.share.mapper.ShareAccessMapper;
import com.dawnstack.share.mapper.ShareLinkMapper;
import com.dawnstack.share.mapper.SharedSessionMapper;
import com.dawnstack.team.dto.TeamDtos.UserInfo;
import com.dawnstack.team.mapper.UserLookupMapper;
import com.dawnstack.team.service.AuditService;
import com.dawnstack.team.service.TeamService;
import org.springframework.security.crypto.password.PasswordEncoder;
import org.springframework.stereotype.Service;
import org.springframework.transaction.annotation.Transactional;

import java.security.SecureRandom;
import java.time.OffsetDateTime;
import java.util.ArrayList;
import java.util.Base64;
import java.util.HashMap;
import java.util.List;
import java.util.Map;

@Service
public class ShareService {

    private final TeamService teamService;
    private final SharedSessionMapper sharedMapper;
    private final ShareLinkMapper linkMapper;
    private final CommentMapper commentMapper;
    private final ShareAccessMapper accessMapper;
    private final UserLookupMapper userLookupMapper;
    private final PasswordEncoder passwordEncoder;
    private final ObjectMapper objectMapper;
    private final RealtimeService realtimeService;
    private final AuditService auditService;
    private final SecureRandom random = new SecureRandom();

    public ShareService(TeamService teamService, SharedSessionMapper sharedMapper, ShareLinkMapper linkMapper,
                        CommentMapper commentMapper, ShareAccessMapper accessMapper, UserLookupMapper userLookupMapper,
                        PasswordEncoder passwordEncoder, ObjectMapper objectMapper, RealtimeService realtimeService,
                        AuditService auditService) {
        this.teamService = teamService;
        this.sharedMapper = sharedMapper;
        this.linkMapper = linkMapper;
        this.commentMapper = commentMapper;
        this.accessMapper = accessMapper;
        this.userLookupMapper = userLookupMapper;
        this.passwordEncoder = passwordEncoder;
        this.objectMapper = objectMapper;
        this.realtimeService = realtimeService;
        this.auditService = auditService;
    }

    // ---------------- 团队共享会话 ----------------

    private static final int MAX_SNAPSHOT_CHARS = 2 * 1024 * 1024;

    @Transactional
    public SharedSessionView shareSession(Long teamId, Long userId, ShareSessionRequest req) {
        teamService.requireMember(teamId, userId);
        SharedSession existing = sharedMapper.selectOne(new LambdaQueryWrapper<SharedSession>()
                .eq(SharedSession::getTeamId, teamId).eq(SharedSession::getSessionId, req.sessionId()));
        // add by ydlixd 2026-12-23: 安全修复 M3，覆盖已有共享会话仅允许原共享者或团队管理员
        if (existing != null && !userId.equals(existing.getSharedBy())) {
            teamService.requireAdmin(teamId, userId);
        }
        OffsetDateTime now = OffsetDateTime.now();
        String snapshotJson = writeJson(req.snapshot());
        // add by ydlixd 2026-12-23: 安全修复 M4，限制快照大小，防止单请求写入超大 JSON
        if (snapshotJson.length() > MAX_SNAPSHOT_CHARS) throw ApiException.badRequest("快照内容过大");
        if (existing == null) {
            SharedSession s = new SharedSession();
            s.setTeamId(teamId);
            s.setSessionId(req.sessionId());
            s.setTitle(req.title());
            s.setAgentKey(req.agentKey());
            s.setSnapshot(snapshotJson);
            s.setSharedBy(userId);
            s.setCreatedAt(now);
            s.setUpdatedAt(now);
            sharedMapper.insert(s);
            existing = s;
        } else {
            existing.setTitle(req.title());
            existing.setAgentKey(req.agentKey());
            existing.setSnapshot(snapshotJson);
            existing.setUpdatedAt(now);
            sharedMapper.updateById(existing);
        }
        auditService.record(teamId, userId, "SESSION_SHARE", "session", existing.getSessionId(), "共享会话：" + existing.getTitle());
        realtimeService.publishToTeam(teamId, "SESSION_SHARED", Map.of("sharedSessionId", existing.getId(), "title", existing.getTitle()));
        return toView(existing);
    }

    public List<SharedSessionView> listTeamSessions(Long teamId, Long userId) {
        teamService.requireMember(teamId, userId);
        List<SharedSession> list = sharedMapper.selectList(new LambdaQueryWrapper<SharedSession>()
                .eq(SharedSession::getTeamId, teamId).orderByDesc(SharedSession::getUpdatedAt));
        List<SharedSessionView> result = new ArrayList<>();
        for (SharedSession s : list) result.add(toView(s));
        return result;
    }

    public SharedSessionView getTeamSession(Long teamId, Long sharedId, Long userId) {
        teamService.requireMember(teamId, userId);
        SharedSession s = sharedMapper.selectById(sharedId);
        if (s == null || !teamId.equals(s.getTeamId())) throw ApiException.notFound("共享会话不存在");
        return toView(s);
    }

    // ---------------- 只读分享链接 ----------------

    @Transactional
    public ShareLinkView createShareLink(Long userId, CreateShareRequest req) {
        if (req.sharedSessionId() == null) throw ApiException.badRequest("sharedSessionId 不能为空");
        SharedSession shared = sharedMapper.selectById(req.sharedSessionId());
        if (shared == null) throw ApiException.notFound("共享会话不存在");
        teamService.requireMember(shared.getTeamId(), userId);
        byte[] bytes = new byte[24];
        random.nextBytes(bytes);
        ShareLink link = new ShareLink();
        link.setToken(Base64.getUrlEncoder().withoutPadding().encodeToString(bytes));
        link.setSharedSessionId(shared.getId());
        if (req.password() != null && !req.password().isBlank()) {
            link.setPasswordHash(passwordEncoder.encode(req.password()));
        }
        link.setExpiresAt(req.expiresAt());
        link.setRevoked(0);
        link.setCreatedBy(userId);
        link.setCreatedAt(OffsetDateTime.now());
        linkMapper.insert(link);
        // add by ydlixd 2026-12-23: 安全修复 M3 配套：审计日志不再记录分享令牌明文，仅记录链接 ID
        auditService.record(shared.getTeamId(), userId, "SHARE_CREATE", "share_link", String.valueOf(link.getId()),
                req.password() != null && !req.password().isBlank() ? "创建带密码分享链接" : "创建公开分享链接");
        return new ShareLinkView(link.getId(), link.getToken(), link.getSharedSessionId(), link.getExpiresAt(), link.getCreatedAt());
    }

    @Transactional
    public ShareContentView resolveShare(String token, String password, String ip) {
        ShareLink link = linkMapper.selectOne(new LambdaQueryWrapper<ShareLink>().eq(ShareLink::getToken, token));
        if (link == null) throw ApiException.notFound("分享链接不存在或已失效");
        SharedSession shared = sharedMapper.selectById(link.getSharedSessionId());
        if (shared == null) throw ApiException.notFound("共享会话不存在");
        if (link.getRevoked() != null && link.getRevoked() == 1) {
            audit(link.getId(), ip, false);
            auditService.record(shared.getTeamId(), null, "SHARE_ACCESS", "share_link", String.valueOf(link.getId()), "访问失败：链接已撤销", ip);
            throw ApiException.notFound("分享链接已撤销");
        }
        if (link.getExpiresAt() != null && link.getExpiresAt().isBefore(OffsetDateTime.now())) {
            audit(link.getId(), ip, false);
            auditService.record(shared.getTeamId(), null, "SHARE_ACCESS", "share_link", String.valueOf(link.getId()), "访问失败：链接已过期", ip);
            throw ApiException.badRequest("分享链接已过期");
        }
        if (link.getPasswordHash() != null) {
            if (password == null || !passwordEncoder.matches(password, link.getPasswordHash())) {
                audit(link.getId(), ip, false);
                auditService.record(shared.getTeamId(), null, "SHARE_ACCESS", "share_link", String.valueOf(link.getId()), "访问失败：密码错误", ip);
                throw ApiException.unauthorized("访问密码错误");
            }
        }
        audit(link.getId(), ip, true);
        auditService.record(shared.getTeamId(), null, "SHARE_ACCESS", "share_link", String.valueOf(link.getId()), "访问成功：" + shared.getTitle(), ip);
        UserInfo author = userLookupMapper.findById(shared.getSharedBy());
        return new ShareContentView(shared.getTitle(), shared.getAgentKey(), readJson(shared.getSnapshot()),
                shared.getUpdatedAt(), author == null ? null : author.getDisplayName());
    }

    @Transactional
    public void revokeShareLink(Long linkId, Long userId) {
        ShareLink link = linkMapper.selectById(linkId);
        if (link == null) throw ApiException.notFound("分享链接不存在");
        SharedSession shared = sharedMapper.selectById(link.getSharedSessionId());
        if (shared == null) throw ApiException.notFound("共享会话不存在");
        // add by ydlixd 2026-12-23: 安全修复 M3，撤销分享链接仅允许创建者或团队管理员
        if (!userId.equals(link.getCreatedBy())) {
            teamService.requireAdmin(shared.getTeamId(), userId);
        }
        link.setRevoked(1);
        linkMapper.updateById(link);
        auditService.record(shared.getTeamId(), userId, "SHARE_REVOKE", "share_link", String.valueOf(linkId), "撤销分享链接");
    }

    // ---------------- 评论 ----------------

    public List<CommentView> listComments(Long sharedId, Long userId) {
        SharedSession shared = sharedMapper.selectById(sharedId);
        if (shared == null) throw ApiException.notFound("共享会话不存在");
        teamService.requireMember(shared.getTeamId(), userId);
        List<Comment> comments = commentMapper.selectList(new LambdaQueryWrapper<Comment>()
                .eq(Comment::getSharedSessionId, sharedId).orderByAsc(Comment::getCreatedAt));
        List<CommentView> result = new ArrayList<>();
        for (Comment c : comments) result.add(toCommentView(c));
        return result;
    }

    @Transactional
    public CommentView addComment(Long sharedId, Long userId, AddCommentRequest req) {
        SharedSession shared = sharedMapper.selectById(sharedId);
        if (shared == null) throw ApiException.notFound("共享会话不存在");
        teamService.requireMember(shared.getTeamId(), userId);
        Comment c = new Comment();
        c.setSharedSessionId(sharedId);
        c.setMessageId(req.messageId());
        c.setAuthorId(userId);
        c.setContent(req.content().trim());
        c.setCreatedAt(OffsetDateTime.now());
        commentMapper.insert(c);
        CommentView view = toCommentView(c);
        Map<String, Object> payload = new HashMap<>();
        payload.put("id", view.id());
        payload.put("sharedSessionId", view.sharedSessionId());
        payload.put("messageId", view.messageId());
        payload.put("authorId", view.authorId());
        payload.put("authorName", view.authorName());
        payload.put("content", view.content());
        payload.put("createdAt", view.createdAt().toString());
        realtimeService.publishToSession(sharedId, "COMMENT_ADDED", payload);
        auditService.record(shared.getTeamId(), userId, "COMMENT_ADD", "comment", String.valueOf(c.getId()), "发表评论：" + c.getContent());
        return view;
    }

    // ---------------- 内部工具 ----------------

    private void audit(Long linkId, String ip, boolean success) {
        ShareAccess a = new ShareAccess();
        a.setShareLinkId(linkId);
        a.setIp(ip);
        a.setSuccess(success ? 1 : 0);
        a.setAccessedAt(OffsetDateTime.now());
        accessMapper.insert(a);
    }

    private SharedSessionView toView(SharedSession s) {
        return new SharedSessionView(s.getId(), s.getTeamId(), s.getSessionId(), s.getTitle(), s.getAgentKey(),
                s.getSharedBy(), s.getCreatedAt(), s.getUpdatedAt(), readJson(s.getSnapshot()));
    }

    private CommentView toCommentView(Comment c) {
        UserInfo u = userLookupMapper.findById(c.getAuthorId());
        return new CommentView(c.getId(), c.getSharedSessionId(), c.getMessageId(), c.getAuthorId(),
                u == null ? "未知用户" : u.getDisplayName(), c.getContent(), c.getCreatedAt());
    }

    private String writeJson(JsonNode node) {
        try {
            return objectMapper.writeValueAsString(node == null ? objectMapper.nullNode() : node);
        } catch (Exception e) {
            throw ApiException.badRequest("快照内容不是合法 JSON");
        }
    }

    private JsonNode readJson(String json) {
        try {
            return json == null ? null : objectMapper.readTree(json);
        } catch (Exception e) {
            return null;
        }
    }
}
