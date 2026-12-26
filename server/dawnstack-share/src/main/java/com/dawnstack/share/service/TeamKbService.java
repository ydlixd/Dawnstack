package com.dawnstack.share.service;

import com.baomidou.mybatisplus.core.conditions.query.LambdaQueryWrapper;
import com.dawnstack.common.exception.ApiException;
import com.dawnstack.realtime.RealtimeService;
import com.dawnstack.share.dto.TeamKbDtos.SaveKbDocRequest;
import com.dawnstack.share.dto.TeamKbDtos.TeamKbDocView;
import com.dawnstack.share.dto.TeamKbDtos.TeamKbSearchView;
import com.dawnstack.share.dto.TeamKbDtos.TeamKbVersionDetail;
import com.dawnstack.share.dto.TeamKbDtos.TeamKbVersionView;
import com.dawnstack.share.entity.TeamKbDoc;
import com.dawnstack.share.entity.TeamKbVersion;
import com.dawnstack.share.mapper.TeamKbDocMapper;
import com.dawnstack.share.mapper.TeamKbVersionMapper;
import com.dawnstack.team.dto.TeamDtos.UserInfo;
import com.dawnstack.team.entity.Team;
import com.dawnstack.team.entity.TeamMember;
import com.dawnstack.team.mapper.TeamMapper;
import com.dawnstack.team.mapper.UserLookupMapper;
import com.dawnstack.team.service.AuditService;
import com.dawnstack.team.service.TeamService;
import org.springframework.beans.factory.annotation.Value;
import org.springframework.stereotype.Service;
import org.springframework.transaction.annotation.Transactional;

import java.time.OffsetDateTime;
import java.util.ArrayList;
import java.util.LinkedHashSet;
import java.util.List;
import java.util.Map;
import java.util.Set;

/** 团队知识库：团队成员共享文档、标签检索（标题×5 / 标签×3 / 正文×1，支持中文二元组）。 */
@Service
public class TeamKbService {

    private final TeamService teamService;
    private final TeamKbDocMapper docMapper;
    private final TeamKbVersionMapper versionMapper;
    private final TeamMapper teamMapper;
    private final UserLookupMapper userLookupMapper;
    private final AuditService auditService;
    private final RealtimeService realtimeService;
    /** 每个文档保留的最大历史版本数（超出后自动清理最旧快照） */
    private final int versionRetain;

    public TeamKbService(TeamService teamService, TeamKbDocMapper docMapper, TeamKbVersionMapper versionMapper,
                         TeamMapper teamMapper, UserLookupMapper userLookupMapper, AuditService auditService,
                         RealtimeService realtimeService, @Value("${dawnstack.kb.version-retain:50}") int versionRetain) {
        this.teamService = teamService;
        this.docMapper = docMapper;
        this.versionMapper = versionMapper;
        this.teamMapper = teamMapper;
        this.userLookupMapper = userLookupMapper;
        this.auditService = auditService;
        this.realtimeService = realtimeService;
        this.versionRetain = Math.max(1, versionRetain);
    }

    public List<TeamKbDocView> list(Long teamId, Long userId) {
        teamService.requireMember(teamId, userId);
        List<TeamKbDoc> rows = docMapper.selectList(new LambdaQueryWrapper<TeamKbDoc>()
                .eq(TeamKbDoc::getTeamId, teamId).orderByDesc(TeamKbDoc::getUpdatedAt));
        List<TeamKbDocView> result = new ArrayList<>();
        for (TeamKbDoc d : rows) result.add(toView(d));
        return result;
    }

    public TeamKbDocView get(Long teamId, Long docId, Long userId) {
        teamService.requireMember(teamId, userId);
        TeamKbDoc d = docMapper.selectById(docId);
        if (d == null || !teamId.equals(d.getTeamId())) throw ApiException.notFound("团队知识库文档不存在");
        return toView(d);
    }

    @Transactional
    public TeamKbDocView save(Long teamId, Long userId, SaveKbDocRequest req) {
        TeamMember member = teamService.requireMember(teamId, userId);
        TeamKbDoc existingDoc = req.id() != null ? requireDoc(teamId, req.id()) : null;
        checkEditPermission(teamId, member, existingDoc);
        String content = req.content().trim();
        if (content.isEmpty()) throw ApiException.badRequest("文档内容不能为空");
        if (content.length() > 2 * 1024 * 1024) throw ApiException.badRequest("文档内容超过 2MB 限制");
        String tags = String.join(",", normalizeTags(req.tags()));
        OffsetDateTime now = OffsetDateTime.now();
        TeamKbDoc doc;
        if (req.id() != null) {
            doc = docMapper.selectById(req.id());
            if (doc == null || !teamId.equals(doc.getTeamId())) throw ApiException.notFound("团队知识库文档不存在");
            doc.setTitle(req.title().trim());
            doc.setContent(content);
            doc.setTags(tags);
            doc.setUpdatedAt(now);
            docMapper.updateById(doc);
            auditService.record(teamId, userId, "KB_UPDATE", "kb_doc", String.valueOf(doc.getId()), "更新团队知识：" + doc.getTitle());
        } else {
            doc = new TeamKbDoc();
            doc.setTeamId(teamId);
            doc.setTitle(req.title().trim());
            doc.setContent(content);
            doc.setTags(tags);
            doc.setCreatedBy(userId);
            doc.setCreatedAt(now);
            doc.setUpdatedAt(now);
            docMapper.insert(doc);
            auditService.record(teamId, userId, "KB_SHARE", "kb_doc", String.valueOf(doc.getId()), "共享知识到团队：" + doc.getTitle());
        }
        TeamKbVersion version = new TeamKbVersion();
        version.setDocId(doc.getId());
        version.setTeamId(teamId);
        version.setTitle(doc.getTitle());
        version.setContent(doc.getContent());
        version.setTags(doc.getTags());
        version.setSavedBy(userId);
        version.setSavedAt(now);
        String customNote = req.note() == null ? "" : req.note().trim();
        version.setNote(!customNote.isEmpty() ? customNote : (req.id() != null ? "更新保存" : "创建文档"));
        versionMapper.insert(version);
        pruneVersions(doc.getId());
        realtimeService.publishToTeam(teamId, "KB_UPDATED", Map.of("docId", String.valueOf(doc.getId()), "title", doc.getTitle()));
        return toView(doc);
    }

    /** 版本保留策略：仅保留最近 versionRetain 个快照，其余最旧版本清理 */
    private void pruneVersions(Long docId) {
        List<TeamKbVersion> all = versionMapper.selectList(new LambdaQueryWrapper<TeamKbVersion>()
                .eq(TeamKbVersion::getDocId, docId).orderByDesc(TeamKbVersion::getId));
        for (int i = versionRetain; i < all.size(); i++) {
            versionMapper.deleteById(all.get(i).getId());
        }
    }

    /** 版本历史列表（最近 20 个快照，带内容预览） */
    public List<TeamKbVersionView> listVersions(Long teamId, Long docId, Long userId) {
        teamService.requireMember(teamId, userId);
        requireDoc(teamId, docId);
        List<TeamKbVersion> rows = versionMapper.selectList(new LambdaQueryWrapper<TeamKbVersion>()
                .eq(TeamKbVersion::getDocId, docId).orderByDesc(TeamKbVersion::getId).last("LIMIT 20"));
        List<TeamKbVersionView> result = new ArrayList<>();
        for (TeamKbVersion v : rows) {
            UserInfo u = userLookupMapper.findById(v.getSavedBy());
            String content = v.getContent() == null ? "" : v.getContent();
            String preview = content.length() > 160 ? content.substring(0, 160) + "…" : content;
            result.add(new TeamKbVersionView(v.getId(), v.getDocId(), v.getTitle(), parseTags(v.getTags()), preview,
                    v.getSavedBy(), u == null ? "未知用户" : u.getDisplayName(), v.getSavedAt(), v.getNote()));
        }
        return result;
    }

    public TeamKbVersionDetail getVersion(Long teamId, Long docId, Long versionId, Long userId) {
        teamService.requireMember(teamId, userId);
        requireDoc(teamId, docId);
        TeamKbVersion v = versionMapper.selectById(versionId);
        if (v == null || !docId.equals(v.getDocId()) || !teamId.equals(v.getTeamId())) {
            throw ApiException.notFound("版本不存在");
        }
        UserInfo u = userLookupMapper.findById(v.getSavedBy());
        return new TeamKbVersionDetail(v.getId(), v.getDocId(), v.getTitle(), v.getContent(), parseTags(v.getTags()),
                v.getSavedBy(), u == null ? "未知用户" : u.getDisplayName(), v.getSavedAt(), v.getNote());
    }

    /** 恢复到指定历史版本：以该版本内容覆盖当前文档，并追加一条新的版本记录 */
    @Transactional
    public TeamKbDocView restore(Long teamId, Long docId, Long versionId, Long userId) {
        TeamMember member = teamService.requireMember(teamId, userId);
        TeamKbDoc doc = requireDoc(teamId, docId);
        checkEditPermission(teamId, member, doc);
        TeamKbVersion v = versionMapper.selectById(versionId);
        if (v == null || !docId.equals(v.getDocId()) || !teamId.equals(v.getTeamId())) {
            throw ApiException.notFound("版本不存在");
        }
        OffsetDateTime now = OffsetDateTime.now();
        doc.setTitle(v.getTitle());
        doc.setContent(v.getContent());
        doc.setTags(v.getTags());
        doc.setUpdatedAt(now);
        docMapper.updateById(doc);
        TeamKbVersion snapshot = new TeamKbVersion();
        snapshot.setDocId(doc.getId());
        snapshot.setTeamId(teamId);
        snapshot.setTitle(doc.getTitle());
        snapshot.setContent(doc.getContent());
        snapshot.setTags(doc.getTags());
        snapshot.setSavedBy(userId);
        snapshot.setSavedAt(now);
        snapshot.setNote("恢复自版本 #" + versionId);
        versionMapper.insert(snapshot);
        pruneVersions(docId);
        auditService.record(teamId, userId, "KB_RESTORE", "kb_doc", String.valueOf(docId),
                "恢复团队知识《" + doc.getTitle() + "》至版本 #" + versionId);
        realtimeService.publishToTeam(teamId, "KB_UPDATED", Map.of("docId", String.valueOf(doc.getId()), "title", doc.getTitle()));
        return toView(doc);
    }

    /**
     * 编辑权限：团队策略为 ADMIN_CREATOR 时，仅 OWNER/ADMIN 可新建文档，编辑/恢复仅限 OWNER/ADMIN 或文档创建者；
     * 策略为 ALL（默认）时所有成员可新建与编辑。
     */
    private void checkEditPermission(Long teamId, TeamMember member, TeamKbDoc doc) {
        Team team = teamMapper.selectById(teamId);
        if (!TeamService.KB_POLICY_ADMIN_CREATOR.equals(TeamService.policyOf(team))) return;
        boolean admin = "OWNER".equals(member.getRole()) || "ADMIN".equals(member.getRole());
        if (admin) return;
        if (doc == null) {
            throw ApiException.forbidden("当前团队知识库设置为仅管理员可新建文档");
        }
        if (!member.getUserId().equals(doc.getCreatedBy())) {
            throw ApiException.forbidden("当前团队知识库设置为仅创建者或管理员可编辑该文档");
        }
    }

    private TeamKbDoc requireDoc(Long teamId, Long docId) {
        TeamKbDoc d = docMapper.selectById(docId);
        if (d == null || !teamId.equals(d.getTeamId())) throw ApiException.notFound("团队知识库文档不存在");
        return d;
    }

    @Transactional
    public void delete(Long teamId, Long docId, Long userId) {
        var member = teamService.requireMember(teamId, userId);
        TeamKbDoc doc = docMapper.selectById(docId);
        if (doc == null || !teamId.equals(doc.getTeamId())) throw ApiException.notFound("团队知识库文档不存在");
        boolean isAdmin = "OWNER".equals(member.getRole()) || "ADMIN".equals(member.getRole());
        if (!isAdmin && !userId.equals(doc.getCreatedBy())) {
            throw ApiException.forbidden("仅创建者或团队管理员可删除该文档");
        }
        docMapper.deleteById(docId);
        auditService.record(teamId, userId, "KB_DELETE", "kb_doc", String.valueOf(docId), "删除团队知识：" + doc.getTitle());
    }

    public List<TeamKbSearchView> search(Long teamId, Long userId, String query, int limit) {
        teamService.requireMember(teamId, userId);
        List<String> terms = extractTerms(query);
        if (terms.isEmpty()) return List.of();
        List<TeamKbDoc> rows = docMapper.selectList(new LambdaQueryWrapper<TeamKbDoc>().eq(TeamKbDoc::getTeamId, teamId));
        List<TeamKbSearchView> results = new ArrayList<>();
        for (TeamKbDoc d : rows) {
            String title = d.getTitle() == null ? "" : d.getTitle();
            String content = d.getContent() == null ? "" : d.getContent();
            String tags = d.getTags() == null ? "" : d.getTags();
            String tl = title.toLowerCase();
            String tl2 = tags.toLowerCase();
            String cl = content.toLowerCase();
            int score = 0;
            for (String t : terms) {
                score += count(tl, t) * 5 + count(tl2, t) * 3 + count(cl, t);
            }
            if (score <= 0) continue;
            results.add(new TeamKbSearchView(d.getId(), title, parseTags(tags), snippet(content, terms), score, d.getUpdatedAt()));
        }
        results.sort((a, b) -> b.score() - a.score());
        int size = Math.max(1, Math.min(50, limit));
        return results.size() > size ? new ArrayList<>(results.subList(0, size)) : results;
    }

    private TeamKbDocView toView(TeamKbDoc d) {
        UserInfo author = userLookupMapper.findById(d.getCreatedBy());
        return new TeamKbDocView(d.getId(), d.getTeamId(), d.getTitle(), d.getContent(), parseTags(d.getTags()),
                d.getCreatedBy(), author == null ? "未知用户" : author.getDisplayName(), d.getCreatedAt(), d.getUpdatedAt());
    }

    static List<String> normalizeTags(List<String> tags) {
        Set<String> set = new LinkedHashSet<>();
        if (tags != null) {
            for (String raw : tags) {
                if (raw == null) continue;
                for (String piece : raw.split("[,，;；\\s]+")) {
                    String t = piece.trim();
                    if (!t.isEmpty()) set.add(t.length() > 20 ? t.substring(0, 20) : t);
                    if (set.size() >= 10) return new ArrayList<>(set);
                }
            }
        }
        return new ArrayList<>(set);
    }

    static List<String> parseTags(String raw) {
        if (raw == null || raw.isBlank()) return List.of();
        return normalizeTags(List.of(raw));
    }

    static List<String> extractTerms(String query) {
        Set<String> set = new LinkedHashSet<>();
        if (query == null) return List.of();
        for (String token : query.toLowerCase().split("[\\s,，。；;、]+")) {
            String t = token.trim();
            if (t.isEmpty()) continue;
            set.add(t);
            if (t.length() > 2 && t.codePoints().anyMatch(c -> c >= 0x4e00 && c <= 0x9fff)) {
                for (int i = 0; i < t.length() - 1; i++) set.add(t.substring(i, i + 2));
            }
        }
        return new ArrayList<>(set);
    }

    private static int count(String haystack, String needle) {
        int c = 0;
        int idx = haystack.indexOf(needle);
        while (idx >= 0) {
            c++;
            idx = haystack.indexOf(needle, idx + needle.length());
        }
        return c;
    }

    private static String snippet(String content, List<String> terms) {
        String lower = content.toLowerCase();
        int pos = -1;
        for (String t : terms) {
            int i = lower.indexOf(t);
            if (i >= 0 && (pos < 0 || i < pos)) pos = i;
        }
        if (pos < 0) return content.length() > 120 ? content.substring(0, 120) : content;
        int start = Math.max(0, pos - 50);
        int end = Math.min(content.length(), pos + 110);
        return (start > 0 ? "…" : "") + content.substring(start, end).replaceAll("\\s+", " ") + (end < content.length() ? "…" : "");
    }
}
