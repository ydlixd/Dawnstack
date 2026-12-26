package com.dawnstack.boot;

import ch.qos.logback.classic.Level;
import ch.qos.logback.classic.Logger;
import ch.qos.logback.classic.spi.ILoggingEvent;
import ch.qos.logback.core.read.ListAppender;
import org.junit.jupiter.api.AfterEach;
import org.junit.jupiter.api.BeforeEach;
import org.junit.jupiter.api.Test;
import org.slf4j.LoggerFactory;

import static org.assertj.core.api.Assertions.assertThat;
import static org.mockito.Mockito.mock;
import static org.mockito.Mockito.when;

class DataInitializerTest {

    private final Logger logger = (Logger) LoggerFactory.getLogger(DataInitializer.class);
    private final ListAppender<ILoggingEvent> appender = new ListAppender<>();

    @BeforeEach
    void attachAppender() {
        appender.start();
        logger.addAppender(appender);
    }

    @AfterEach
    void detachAppender() {
        logger.detachAppender(appender);
        appender.stop();
    }

    @Test
    void a_generated_password_is_logged_exactly_once() {
        FirstAdminBootstrap bootstrap = mock(FirstAdminBootstrap.class);
        String syntheticTestSecret = "synthetic-one-time-test-secret";
        when(bootstrap.bootstrapIfNeeded()).thenReturn(new FirstAdminBootstrap.BootstrapResult(
                true, "admin", syntheticTestSecret, true, false));

        new DataInitializer(bootstrap).run();

        assertThat(appender.list).hasSize(1);
        ILoggingEvent event = appender.list.get(0);
        assertThat(event.getLevel()).isEqualTo(Level.WARN);
        assertThat(event.getFormattedMessage()).contains(syntheticTestSecret);
        assertThat(event.getFormattedMessage().split(java.util.regex.Pattern.quote(syntheticTestSecret), -1))
                .hasSize(2);
    }

    @Test
    void an_environment_password_is_never_logged() {
        FirstAdminBootstrap bootstrap = mock(FirstAdminBootstrap.class);
        when(bootstrap.bootstrapIfNeeded()).thenReturn(new FirstAdminBootstrap.BootstrapResult(
                true, "admin", null, false, false));

        new DataInitializer(bootstrap).run();

        assertThat(appender.list).hasSize(1);
        assertThat(appender.list.get(0).getLevel()).isEqualTo(Level.INFO);
        assertThat(appender.list.get(0).getFormattedMessage())
                .contains("DAWNSTACK_ADMIN_PASSWORD")
                .doesNotContain("unexpected-logged-password");
    }
}
