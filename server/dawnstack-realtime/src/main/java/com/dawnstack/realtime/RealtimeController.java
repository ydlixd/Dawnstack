package com.dawnstack.realtime;

import org.springframework.messaging.handler.annotation.DestinationVariable;
import org.springframework.messaging.handler.annotation.MessageMapping;
import org.springframework.messaging.handler.annotation.SendTo;
import org.springframework.stereotype.Controller;

import java.util.Map;

/** 简单的 STOMP 心跳/回声端点：客户端发送到 /app/team.{id}/ping，广播到 /topic/team.{id}。 */
@Controller
public class RealtimeController {

    @MessageMapping("/team.{teamId}/ping")
    @SendTo("/topic/team.{teamId}")
    public RealtimeEvent ping(@DestinationVariable Long teamId, Map<String, Object> payload) {
        return RealtimeEvent.of("PONG", Map.of("teamId", teamId, "echo", payload == null ? Map.of() : payload));
    }
}
