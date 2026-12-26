package com.dawnstack.share.controller;

import com.dawnstack.common.model.Result;
import com.dawnstack.common.security.CurrentUser;
import com.dawnstack.share.dto.ShareDtos.AddCommentRequest;
import com.dawnstack.share.dto.ShareDtos.CommentView;
import com.dawnstack.share.dto.ShareDtos.CreateShareRequest;
import com.dawnstack.share.dto.ShareDtos.ShareContentView;
import com.dawnstack.share.dto.ShareDtos.ShareLinkView;
import com.dawnstack.share.dto.ShareDtos.ShareSessionRequest;
import com.dawnstack.share.dto.ShareDtos.SharedSessionView;
import com.dawnstack.share.service.ShareService;
import jakarta.servlet.http.HttpServletRequest;
import jakarta.validation.Valid;
import org.springframework.web.bind.annotation.DeleteMapping;
import org.springframework.web.bind.annotation.GetMapping;
import org.springframework.web.bind.annotation.PathVariable;
import org.springframework.web.bind.annotation.PostMapping;
import org.springframework.web.bind.annotation.RequestBody;
import org.springframework.web.bind.annotation.RequestMapping;
import org.springframework.web.bind.annotation.RequestParam;
import org.springframework.web.bind.annotation.RestController;

import java.util.List;

@RestController
@RequestMapping("/api/v1")
public class ShareController {

    private final ShareService shareService;

    public ShareController(ShareService shareService) {
        this.shareService = shareService;
    }

    @GetMapping("/teams/{teamId}/sessions")
    public Result<List<SharedSessionView>> listTeamSessions(@PathVariable Long teamId) {
        return Result.ok(shareService.listTeamSessions(teamId, CurrentUser.id()));
    }

    @PostMapping("/teams/{teamId}/sessions")
    public Result<SharedSessionView> shareSession(@PathVariable Long teamId, @Valid @RequestBody ShareSessionRequest req) {
        return Result.ok(shareService.shareSession(teamId, CurrentUser.id(), req));
    }

    @GetMapping("/teams/{teamId}/sessions/{sharedId}")
    public Result<SharedSessionView> getTeamSession(@PathVariable Long teamId, @PathVariable Long sharedId) {
        return Result.ok(shareService.getTeamSession(teamId, sharedId, CurrentUser.id()));
    }

    @PostMapping("/shares")
    public Result<ShareLinkView> createShare(@Valid @RequestBody CreateShareRequest req) {
        return Result.ok(shareService.createShareLink(CurrentUser.id(), req));
    }

    @GetMapping("/shares/{token}")
    public Result<ShareContentView> resolveShare(@PathVariable String token,
                                                 @RequestParam(required = false) String password,
                                                 HttpServletRequest request) {
        // add by ydlixd 2026-12-23: 安全修复 H1/M6，经代理校验后取真实来源 IP（旧实现取 X-Forwarded-For 首段可伪造）
        String ip = com.dawnstack.common.web.ClientIp.resolve(request);
        return Result.ok(shareService.resolveShare(token, password, ip));
    }

    @DeleteMapping("/shares/{id}")
    public Result<Void> revokeShare(@PathVariable Long id) {
        shareService.revokeShareLink(id, CurrentUser.id());
        return Result.ok();
    }

    @GetMapping("/sessions/{sharedId}/comments")
    public Result<List<CommentView>> listComments(@PathVariable Long sharedId) {
        return Result.ok(shareService.listComments(sharedId, CurrentUser.id()));
    }

    @PostMapping("/sessions/{sharedId}/comments")
    public Result<CommentView> addComment(@PathVariable Long sharedId, @Valid @RequestBody AddCommentRequest req) {
        return Result.ok(shareService.addComment(sharedId, CurrentUser.id(), req));
    }
}
