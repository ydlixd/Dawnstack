package com.dawnstack.auth.controller;

import com.dawnstack.auth.dto.AuthDtos.LoginRequest;
import com.dawnstack.auth.dto.AuthDtos.LogoutRequest;
import com.dawnstack.auth.dto.AuthDtos.OidcAuthorizeRequest;
import com.dawnstack.auth.dto.AuthDtos.OidcCallbackRequest;
import com.dawnstack.auth.dto.AuthDtos.RefreshRequest;
import com.dawnstack.auth.dto.AuthDtos.RegisterRequest;
import com.dawnstack.auth.dto.AuthDtos.TokenResponse;
import com.dawnstack.auth.dto.AuthDtos.UserView;
import com.dawnstack.auth.service.AuthService;
import com.dawnstack.auth.service.OidcService;
import com.dawnstack.common.model.Result;
import com.dawnstack.common.security.CurrentUser;
import jakarta.validation.Valid;
import org.springframework.web.bind.annotation.GetMapping;
import org.springframework.web.bind.annotation.PostMapping;
import org.springframework.web.bind.annotation.RequestBody;
import org.springframework.web.bind.annotation.RequestMapping;
import org.springframework.web.bind.annotation.RestController;

@RestController
@RequestMapping("/api/v1/auth")
public class AuthController {

    private final AuthService authService;
    private final OidcService oidcService;

    public AuthController(AuthService authService, OidcService oidcService) {
        this.authService = authService;
        this.oidcService = oidcService;
    }

    @PostMapping("/register")
    public Result<TokenResponse> register(@Valid @RequestBody RegisterRequest req) {
        return Result.ok(authService.register(req));
    }

    @PostMapping("/login")
    public Result<TokenResponse> login(@Valid @RequestBody LoginRequest req) {
        return Result.ok(authService.login(req));
    }

    @PostMapping("/refresh")
    public Result<TokenResponse> refresh(@Valid @RequestBody RefreshRequest req) {
        return Result.ok(authService.refresh(req));
    }

    @PostMapping("/logout")
    public Result<Void> logout(@RequestBody(required = false) LogoutRequest req) {
        authService.logout(CurrentUser.id(), req == null ? null : req.refreshToken());
        return Result.ok();
    }

    @GetMapping("/me")
    public Result<UserView> me() {
        return Result.ok(authService.me(CurrentUser.id()));
    }

    @GetMapping("/oidc/status")
    public Result<java.util.Map<String, Object>> oidcStatus() {
        return Result.ok(oidcService.status());
    }

    @PostMapping("/oidc/authorize")
    public Result<OidcService.OidcAuthorizeResult> oidcAuthorize(@RequestBody(required = false) OidcAuthorizeRequest req) {
        return Result.ok(oidcService.authorize(req == null ? null : req.redirectUri()));
    }

    @PostMapping("/oidc/callback")
    public Result<TokenResponse> oidcCallback(@RequestBody OidcCallbackRequest req) {
        return Result.ok(oidcService.callback(req.code(), req.state(), req.redirectUri()));
    }
}
