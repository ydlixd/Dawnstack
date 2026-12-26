package com.dawnstack.share.entity;

import com.baomidou.mybatisplus.annotation.IdType;
import com.baomidou.mybatisplus.annotation.TableId;
import com.baomidou.mybatisplus.annotation.TableName;
import lombok.Data;

import java.time.OffsetDateTime;

@Data
@TableName("qs_team_kb_version")
public class TeamKbVersion {
    @TableId(type = IdType.AUTO)
    private Long id;
    private Long docId;
    private Long teamId;
    private String title;
    private String content;
    private String tags;
    private Long savedBy;
    private OffsetDateTime savedAt;
    private String note;
}
