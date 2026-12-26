package com.dawnstack.share.entity;

import com.baomidou.mybatisplus.annotation.IdType;
import com.baomidou.mybatisplus.annotation.TableId;
import com.baomidou.mybatisplus.annotation.TableName;
import lombok.Data;

import java.time.OffsetDateTime;

@Data
@TableName("qs_share_access")
public class ShareAccess {
    @TableId(type = IdType.AUTO)
    private Long id;
    private Long shareLinkId;
    private String ip;
    private Integer success;
    private OffsetDateTime accessedAt;
}
