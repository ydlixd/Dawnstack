package com.dawnstack.realtime;

import org.springframework.messaging.simp.SimpMessagingTemplate;
import org.springframework.stereotype.Service;

import java.util.Map;

@Service
public class RealtimeService {

    private final SimpMessagingTemplate messagingTemplate;

    public RealtimeService(SimpMessagingTemplate messagingTemplate) {
        this.messagingTemplate = messagingTemplate;
    }

    public void publishToTeam(Long teamId, String type, Map<String, Object> payload) {
        messagingTemplate.convertAndSend("/topic/team." + teamId, RealtimeEvent.of(type, payload));
    }

    public void publishToSession(Long sharedSessionId, String type, Map<String, Object> payload) {
        messagingTemplate.convertAndSend("/topic/session." + sharedSessionId, RealtimeEvent.of(type, payload));
    }

    public void publishToUser(Long userId, String type, Map<String, Object> payload) {
        messagingTemplate.convertAndSend("/topic/user." + userId, RealtimeEvent.of(type, payload));
    }
}
