package com.dawnstack.boot;

import com.dawnstack.auth.entity.User;
import com.dawnstack.auth.mapper.UserMapper;
import com.dawnstack.team.entity.Team;
import com.dawnstack.team.mapper.TeamMapper;
import com.dawnstack.team.mapper.TeamMemberMapper;
import org.junit.jupiter.api.BeforeEach;
import org.junit.jupiter.api.Test;
import org.mockito.ArgumentCaptor;
import org.springframework.security.crypto.bcrypt.BCryptPasswordEncoder;
import org.springframework.security.crypto.password.PasswordEncoder;

import java.util.List;
import java.util.concurrent.atomic.AtomicLong;

import static org.assertj.core.api.Assertions.assertThat;
import static org.assertj.core.api.Assertions.assertThatThrownBy;
import static org.mockito.ArgumentMatchers.any;
import static org.mockito.Mockito.mock;
import static org.mockito.Mockito.never;
import static org.mockito.Mockito.verify;
import static org.mockito.Mockito.verifyNoInteractions;
import static org.mockito.Mockito.when;

class FirstAdminBootstrapTest {

    private UserMapper userMapper;
    private TeamMapper teamMapper;
    private TeamMemberMapper memberMapper;
    private final PasswordEncoder passwordEncoder = new BCryptPasswordEncoder();

    @BeforeEach
    void setUp() {
        userMapper = mock(UserMapper.class);
        teamMapper = mock(TeamMapper.class);
        memberMapper = mock(TeamMemberMapper.class);
        AtomicLong ids = new AtomicLong(100);
        when(userMapper.insert(any(User.class))).thenAnswer(invocation -> {
            invocation.<User>getArgument(0).setId(ids.incrementAndGet());
            return 1;
        });
        when(teamMapper.insert(any(Team.class))).thenAnswer(invocation -> {
            invocation.<Team>getArgument(0).setId(ids.incrementAndGet());
            return 1;
        });
    }

    private FirstAdminBootstrap bootstrap(String configuredPassword, boolean seedDemo) {
        return new FirstAdminBootstrap(userMapper, teamMapper, memberMapper, passwordEncoder,
                configuredPassword, seedDemo);
    }

    @Test
    void empty_database_gets_a_generated_bcrypt_password_and_no_demo_account() {
        when(userMapper.selectCount(any())).thenReturn(0L);

        FirstAdminBootstrap.BootstrapResult result = bootstrap("", false).bootstrapIfNeeded();

        assertThat(result.created()).isTrue();
        assertThat(result.username()).isEqualTo("admin");
        assertThat(result.passwordGenerated()).isTrue();
        assertThat(result.initialPassword()).hasSize(24);
        assertThat(result.demoSeeded()).isFalse();

        ArgumentCaptor<User> users = ArgumentCaptor.forClass(User.class);
        verify(userMapper).insert(users.capture());
        User admin = users.getValue();
        assertThat(admin.getUsername()).isEqualTo("admin");
        assertThat(admin.getStatus()).isEqualTo(1);
        assertThat(admin.getPasswordHash()).isNotEqualTo(result.initialPassword());
        assertThat(admin.getPasswordHash()).startsWith("$2");
        assertThat(passwordEncoder.matches(result.initialPassword(), admin.getPasswordHash())).isTrue();

        ArgumentCaptor<Team> teams = ArgumentCaptor.forClass(Team.class);
        verify(teamMapper).insert(teams.capture());
        assertThat(teams.getValue().getOwnerId()).isEqualTo(admin.getId());
        assertThat(teams.getValue().getName()).isNotBlank();
    }

    @Test
    void configured_password_is_hashed_and_never_returned_for_logging() {
        when(userMapper.selectCount(any())).thenReturn(0L);
        String configured = "unit-test-only-bootstrap-passphrase";

        FirstAdminBootstrap.BootstrapResult result = bootstrap(configured, false).bootstrapIfNeeded();

        assertThat(result.created()).isTrue();
        assertThat(result.passwordGenerated()).isFalse();
        assertThat(result.initialPassword()).isNull();

        ArgumentCaptor<User> users = ArgumentCaptor.forClass(User.class);
        verify(userMapper).insert(users.capture());
        User admin = users.getValue();
        assertThat(admin.getPasswordHash()).isNotEqualTo(configured);
        assertThat(passwordEncoder.matches(configured, admin.getPasswordHash())).isTrue();
    }

    @Test
    void existing_users_are_never_changed_or_reset() {
        when(userMapper.selectCount(any())).thenReturn(1L);

        FirstAdminBootstrap.BootstrapResult result = bootstrap("", true).bootstrapIfNeeded();

        assertThat(result.created()).isFalse();
        verify(userMapper, never()).insert(any(User.class));
        verifyNoInteractions(teamMapper, memberMapper);
    }

    @Test
    void weak_configured_password_fails_before_any_write() {
        when(userMapper.selectCount(any())).thenReturn(0L);

        assertThatThrownBy(() -> bootstrap("short", false).bootstrapIfNeeded())
                .isInstanceOf(IllegalStateException.class)
                .hasMessageContaining("DAWNSTACK_ADMIN_PASSWORD");

        verify(userMapper, never()).insert(any(User.class));
        verifyNoInteractions(teamMapper, memberMapper);
    }

    @Test
    void opt_in_demo_account_is_disabled_and_has_no_recoverable_password() {
        when(userMapper.selectCount(any())).thenReturn(0L);

        FirstAdminBootstrap.BootstrapResult result = bootstrap("", true).bootstrapIfNeeded();

        assertThat(result.demoSeeded()).isTrue();
        ArgumentCaptor<User> users = ArgumentCaptor.forClass(User.class);
        verify(userMapper, org.mockito.Mockito.times(2)).insert(users.capture());
        List<User> inserted = users.getAllValues();
        User demo = inserted.stream().filter(user -> "demo".equals(user.getUsername())).findFirst().orElseThrow();
        assertThat(demo.getStatus()).isZero();
        assertThat(demo.getPasswordHash()).startsWith("$2");
        assertThat(passwordEncoder.matches("demo", demo.getPasswordHash())).isFalse();
        assertThat(passwordEncoder.matches(result.initialPassword(), demo.getPasswordHash())).isFalse();
    }
}
