package com.dawnstack.boot.ws;

import com.dawnstack.auth.service.JwtService;
import com.dawnstack.common.exception.ApiException;
import com.dawnstack.common.security.AuthUser;
import com.dawnstack.share.entity.SharedSession;
import com.dawnstack.share.mapper.SharedSessionMapper;
import com.dawnstack.team.service.TeamService;
import io.jsonwebtoken.JwtException;
import org.springframework.messaging.Message;
import org.springframework.messaging.MessageChannel;
import org.springframework.messaging.MessagingException;
import org.springframework.messaging.simp.stomp.StompCommand;
import org.springframework.messaging.simp.stomp.StompHeaderAccessor;
import org.springframework.messaging.support.ChannelInterceptor;
import org.springframework.messaging.support.MessageHeaderAccessor;
import org.springframework.stereotype.Component;

import java.security.Principal;
import java.util.regex.Matcher;
import java.util.regex.Pattern;

/**
 * STOMP 鉴权拦截器：
 * 1. CONNECT 必须携带 Authorization: Bearer &lt;JWT&gt;，解析成功后写入会话 Principal；
 * 2. SUBSCRIBE 校验目标主题权限：
 *    /topic/session.{id} 需为对应共享会话所属团队成员；
 *    /topic/team.{id}    需为该团队成员；
 *    /topic/user.{id}    仅允许订阅自己的主题；其余主题一律拒绝；
 * 3. SEND 只允许发送到 /app/** 应用目标，且同样做权限校验：
 *    add by ydlixd 2026-12-23 安全修复 C2/M5：旧实现未拦截 SEND，任意已认证用户可直接向
 *    /topic/team.{id}、/topic/session.{id} 广播伪造消息（绕过成员校验）；/app/team.{id}/ping
 *    也未校验发送者是否为该团队成员。
 */
@Component
public class StompAuthChannelInterceptor implements ChannelInterceptor {

    private static final Pattern P_SESSION = Pattern.compile("^/topic/session\\.(\\d+)$");
    private static final Pattern P_TEAM = Pattern.compile("^/topic/team\\.(\\d+)$");
    private static final Pattern P_USER = Pattern.compile("^/topic/user\\.(\\d+)$");
    private static final Pattern P_APP_TEAM_PING = Pattern.compile("^/app/team\\.(\\d+)/ping$");
    private static final String APP_PREFIX = "/app/";

    private final JwtService jwtService;
    private final TeamService teamService;
    private final SharedSessionMapper sharedSessionMapper;

    public StompAuthChannelInterceptor(JwtService jwtService, TeamService teamService, SharedSessionMapper sharedSessionMapper) {
        this.jwtService = jwtService;
        this.teamService = teamService;
        this.sharedSessionMapper = sharedSessionMapper;
    }

    @Override
    public Message<?> preSend(Message<?> message, MessageChannel channel) {
        StompHeaderAccessor accessor = MessageHeaderAccessor.getAccessor(message, StompHeaderAccessor.class);
        if (accessor == null || accessor.getCommand() == null) {
            return message;
        }
        StompCommand cmd = accessor.getCommand();
        if (StompCommand.CONNECT.equals(cmd)) {
            String header = accessor.getFirstNativeHeader("Authorization");
            if (header == null || header.isBlank()) header = accessor.getFirstNativeHeader("authorization");
            if (header == null || !header.startsWith("Bearer ")) {
                throw new MessagingException("缺少认证令牌（CONNECT 需携带 Authorization: Bearer <token>）");
            }
            try {
                AuthUser user = jwtService.parseAccessToken(header.substring(7).trim());
                accessor.setUser(user);
            } catch (JwtException | IllegalArgumentException e) {
                throw new MessagingException("令牌无效或已过期");
            }
        } else if (StompCommand.SUBSCRIBE.equals(cmd)) {
            Principal principal = accessor.getUser();
            if (!(principal instanceof AuthUser user)) {
                throw new MessagingException("未认证，禁止订阅");
            }
            String destination = accessor.getDestination();
            if (destination == null) throw new MessagingException("缺少订阅目标");
            authorizeSubscribe(destination, user);
        } else if (StompCommand.SEND.equals(cmd)) {
            Principal principal = accessor.getUser();
            if (!(principal instanceof AuthUser user)) {
                throw new MessagingException("未认证，禁止发送");
            }
            String destination = accessor.getDestination();
            if (destination == null || !destination.startsWith(APP_PREFIX)) {
                throw new MessagingException("不允许直接向代理主题发送消息");
            }
            authorizeSend(destination, user);
        }
        return message;
    }

    private void authorizeSend(String destination, AuthUser user) {
        Matcher mp = P_APP_TEAM_PING.matcher(destination);
        if (mp.matches()) {
            long teamId = Long.parseLong(mp.group(1));
            try {
                teamService.requireMember(teamId, user.id());
            } catch (ApiException e) {
                throw new MessagingException("无权向该团队发送消息");
            }
            return;
        }
        throw new MessagingException("不允许发送到该目标：" + destination);
    }

    private void authorizeSubscribe(String destination, AuthUser user) {
        Matcher ms = P_SESSION.matcher(destination);
        if (ms.matches()) {
            long sharedId = Long.parseLong(ms.group(1));
            SharedSession shared = sharedSessionMapper.selectById(sharedId);
            if (shared == null) throw new MessagingException("共享会话不存在");
            try {
                teamService.requireMember(shared.getTeamId(), user.id());
            } catch (ApiException e) {
                throw new MessagingException("无权订阅该共享会话");
            }
            return;
        }
        Matcher mt = P_TEAM.matcher(destination);
        if (mt.matches()) {
            long teamId = Long.parseLong(mt.group(1));
            try {
                teamService.requireMember(teamId, user.id());
            } catch (ApiException e) {
                throw new MessagingException("无权订阅该团队主题");
            }
            return;
        }
        Matcher mu = P_USER.matcher(destination);
        if (mu.matches()) {
            long uid = Long.parseLong(mu.group(1));
            if (!user.id().equals(uid)) throw new MessagingException("无权订阅其他用户主题");
            return;
        }
        throw new MessagingException("不允许订阅该主题：" + destination);
    }
}
