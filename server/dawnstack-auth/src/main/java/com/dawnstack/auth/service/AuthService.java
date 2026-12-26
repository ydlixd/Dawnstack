package com.dawnstack.auth.service;

import com.baomidou.mybatisplus.core.conditions.query.LambdaQueryWrapper;
import com.dawnstack.auth.dto.AuthDtos.LoginRequest;
import com.dawnstack.auth.dto.AuthDtos.RefreshRequest;
import com.dawnstack.auth.dto.AuthDtos.RegisterRequest;
import com.dawnstack.auth.dto.AuthDtos.TokenResponse;
import com.dawnstack.auth.dto.AuthDtos.UserView;
import com.dawnstack.auth.entity.User;
import com.dawnstack.auth.mapper.UserMapper;
import com.dawnstack.common.exception.ApiException;
import org.springframework.beans.factory.annotation.Value;
import org.springframework.security.crypto.password.PasswordEncoder;
import org.springframework.stereotype.Service;

import java.time.OffsetDateTime;
import java.util.UUID;

@Service
public class AuthService {

    private final UserMapper userMapper;
    private final PasswordEncoder passwordEncoder;
    private final JwtService jwtService;
    private final RefreshTokenStore refreshTokenStore;
    private final long refreshTtlSeconds;
    /** 用户不存在时仍执行一次 bcrypt 比较，避免通过响应耗时枚举用户名（安全修复 H4） */
    private final String dummyPasswordHash;

    public AuthService(UserMapper userMapper, PasswordEncoder passwordEncoder, JwtService jwtService,
                       RefreshTokenStore refreshTokenStore, JwtProperties jwtProperties) {
        this.userMapper = userMapper;
        this.passwordEncoder = passwordEncoder;
        this.jwtService = jwtService;
        this.refreshTokenStore = refreshTokenStore;
        this.refreshTtlSeconds = jwtProperties.getRefreshTokenTtl().toSeconds();
        this.dummyPasswordHash = passwordEncoder.encode("dawnstack-timing-equalizer");
    }

    public TokenResponse register(RegisterRequest req) {
        // add by ydlixd 2026-12-23: 安全修复 H3/H4。
        // oidc_ 前缀保留给 OIDC 身份映射用户名，禁止本地注册，避免预注册同名账号劫持 SSO 登录。
        if (req.username() != null && req.username().toLowerCase(java.util.Locale.ROOT).startsWith("oidc_")) {
            throw ApiException.badRequest("该用户名为系统保留前缀");
        }
        Long exists = userMapper.selectCount(new LambdaQueryWrapper<User>().eq(User::getUsername, req.username()));
        if (exists != null && exists > 0) {
            // 统一冲突文案，降低用户名枚举价值
            throw ApiException.conflict("用户名不可用");
        }
        User user = new User();
        user.setUsername(req.username());
        user.setPasswordHash(passwordEncoder.encode(req.password()));
        user.setDisplayName(req.displayName() == null || req.displayName().isBlank() ? req.username() : req.displayName());
        user.setEmail(req.email());
        user.setStatus(1);
        user.setCreatedAt(OffsetDateTime.now());
        userMapper.insert(user);
        return issueTokens(user);
    }

    public TokenResponse login(LoginRequest req) {
        User user = userMapper.selectOne(new LambdaQueryWrapper<User>().eq(User::getUsername, req.username()));
        // add by ydlixd 2026-12-23: 安全修复 H4，用户不存在时也做一次 bcrypt 校验，消除时间差枚举
        if (user == null) {
            passwordEncoder.matches(req.password() == null ? "" : req.password(), dummyPasswordHash);
            throw ApiException.unauthorized("用户名或密码错误");
        }
        if (!passwordEncoder.matches(req.password() == null ? "" : req.password(), user.getPasswordHash())) {
            throw ApiException.unauthorized("用户名或密码错误");
        }
        if (user.getStatus() == null || user.getStatus() != 1) {
            throw ApiException.forbidden("账号已被禁用");
        }
        return issueTokens(user);
    }

    /** OIDC 登录：按外部身份映射到本地用户（不存在则自动创建），签发本地 JWT/刷新令牌 */
    public TokenResponse oidcLogin(String username, String displayName, String email) {
        // add by ydlixd 2026-12-23: 安全修复 H3，只映射 oidc_ 前缀的 OIDC 账号，禁止 OIDC 身份命中本地注册账号
        if (username == null || !username.startsWith("oidc_")) {
            throw ApiException.badRequest("非法的 OIDC 用户名映射");
        }
        User user = userMapper.selectOne(new LambdaQueryWrapper<User>().eq(User::getUsername, username));
        if (user == null) {
            user = new User();
            user.setUsername(username);
            user.setPasswordHash(passwordEncoder.encode("oidc-" + UUID.randomUUID()));
            user.setDisplayName(displayName == null || displayName.isBlank() ? username : displayName);
            user.setEmail(email);
            user.setStatus(1);
            user.setCreatedAt(OffsetDateTime.now());
            userMapper.insert(user);
        } else {
            if (user.getStatus() == null || user.getStatus() != 1) throw ApiException.forbidden("账号已被禁用");
            if (displayName != null && !displayName.isBlank() && !displayName.equals(user.getDisplayName())) {
                user.setDisplayName(displayName);
                userMapper.updateById(user);
            }
        }
        return issueTokens(user);
    }

    public TokenResponse refresh(RefreshRequest req) {
        RefreshTokenStore.Entry entry = refreshTokenStore.consume(req.refreshToken())
                .orElseThrow(() -> ApiException.unauthorized("刷新令牌无效或已过期"));
        User user = userMapper.selectById(entry.userId());
        if (user == null || user.getStatus() == null || user.getStatus() != 1) {
            throw ApiException.unauthorized("用户不存在或已被禁用");
        }
        return issueTokens(user);
    }

    public void logout(Long userId, String refreshToken) {
        if (refreshToken != null && !refreshToken.isBlank()) {
            refreshTokenStore.revoke(refreshToken);
        } else {
            refreshTokenStore.revokeAllForUser(userId);
        }
    }

    public UserView me(Long userId) {
        User user = userMapper.selectById(userId);
        if (user == null) throw ApiException.notFound("用户不存在");
        return toView(user);
    }

    private TokenResponse issueTokens(User user) {
        String accessToken = jwtService.generateAccessToken(user);
        String refreshToken = refreshTokenStore.issue(user.getId(), refreshTtlSeconds);
        return new TokenResponse(accessToken, refreshToken, jwtService.accessTokenTtlSeconds(), toView(user));
    }

    public static UserView toView(User user) {
        return new UserView(user.getId(), user.getUsername(), user.getDisplayName(), user.getEmail());
    }
}
