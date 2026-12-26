package com.dawnstack.team.service;

import com.baomidou.mybatisplus.core.conditions.query.LambdaQueryWrapper;
import com.dawnstack.team.dto.TeamDtos.AuditLogView;
import com.dawnstack.team.dto.TeamDtos.UserInfo;
import com.dawnstack.team.entity.AuditLog;
import com.dawnstack.team.mapper.AuditLogMapper;
import com.dawnstack.team.mapper.UserLookupMapper;
import jakarta.servlet.http.HttpServletRequest;
import org.springframework.stereotype.Service;
import org.springframework.transaction.annotation.Propagation;
import org.springframework.transaction.annotation.Transactional;
import org.springframework.web.context.request.RequestAttributes;
import org.springframework.web.context.request.RequestContextHolder;
import org.springframework.web.context.request.ServletRequestAttributes;

import java.time.OffsetDateTime;
import java.util.ArrayList;
import java.util.List;

/** 审计日志服务：记录团队关键操作与分享访问，并供团队管理员查询。 */
@Service
public class AuditService {

    private final AuditLogMapper auditLogMapper;
    private final UserLookupMapper userLookupMapper;

    public AuditService(AuditLogMapper auditLogMapper, UserLookupMapper userLookupMapper) {
        this.auditLogMapper = auditLogMapper;
        this.userLookupMapper = userLookupMapper;
    }

    @Transactional(propagation = Propagation.REQUIRES_NEW)
    public void record(Long teamId, Long actorId, String action, String resourceType, String resourceId, String detail) {
        record(teamId, actorId, action, resourceType, resourceId, detail, currentIp());
    }

    @Transactional(propagation = Propagation.REQUIRES_NEW)
    public void record(Long teamId, Long actorId, String action, String resourceType, String resourceId, String detail, String ip) {
        try {
            AuditLog log = new AuditLog();
            log.setTeamId(teamId);
            log.setActorId(actorId);
            log.setAction(action);
            log.setResourceType(resourceType);
            log.setResourceId(resourceId);
            log.setDetail(detail == null ? null : (detail.length() > 500 ? detail.substring(0, 500) : detail));
            log.setIp(ip);
            log.setCreatedAt(OffsetDateTime.now());
            auditLogMapper.insert(log);
        } catch (Exception e) {
            // 审计写入失败不影响主业务
        }
    }

    public List<AuditLogView> list(Long teamId, int limit, String action) {
        int size = Math.max(1, Math.min(200, limit));
        LambdaQueryWrapper<AuditLog> q = new LambdaQueryWrapper<AuditLog>()
                .eq(AuditLog::getTeamId, teamId)
                .orderByDesc(AuditLog::getId)
                .last("LIMIT " + size);
        if (action != null && !action.isBlank()) {
            q.eq(AuditLog::getAction, action.trim().toUpperCase());
        }
        List<AuditLog> rows = auditLogMapper.selectList(q);
        List<AuditLogView> result = new ArrayList<>();
        for (AuditLog r : rows) {
            String actorName = null;
            if (r.getActorId() != null) {
                UserInfo u = userLookupMapper.findById(r.getActorId());
                actorName = u == null ? "未知用户" : u.getDisplayName();
            }
            result.add(new AuditLogView(r.getId(), r.getTeamId(), r.getActorId(), actorName, r.getAction(),
                    r.getResourceType(), r.getResourceId(), r.getDetail(), r.getIp(), r.getCreatedAt()));
        }
        return result;
    }

    private String currentIp() {
        try {
            RequestAttributes attrs = RequestContextHolder.getRequestAttributes();
            if (attrs instanceof ServletRequestAttributes sra) {
                // add by ydlixd 2026-12-23: 安全修复 M6，改为经代理校验后取最右侧来源 IP，防止伪造 X-Forwarded-For 污染审计日志
                return com.dawnstack.common.web.ClientIp.resolve(sra.getRequest());
            }
        } catch (Exception ignored) {
        }
        return null;
    }
}
