package com.dawnstack.auth.dto;

import jakarta.validation.constraints.Email;
import jakarta.validation.constraints.NotBlank;
import jakarta.validation.constraints.Size;

public final class AuthDtos {

    private AuthDtos() {
    }

    public record LoginRequest(@NotBlank String username, @NotBlank String password) {
    }

    public record RegisterRequest(
            @NotBlank @Size(min = 3, max = 32) String username,
            @NotBlank @Size(min = 6, max = 64) String password,
            @Size(max = 64) String displayName,
            @Email @Size(max = 128) String email) {
    }

    public record RefreshRequest(@NotBlank String refreshToken) {
    }

    public record LogoutRequest(String refreshToken) {
    }

    public record OidcAuthorizeRequest(String redirectUri) {
    }

    public record OidcCallbackRequest(String code, String state, String redirectUri) {
    }

    public record UserView(Long id, String username, String displayName, String email) {
    }

    public record TokenResponse(String accessToken, String refreshToken, long expiresIn, UserView user) {
    }
}
