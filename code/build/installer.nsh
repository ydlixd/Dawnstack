!ifndef BUILD_UNINSTALLER
; Dawnstack 安装向导：不要求输入本机登录账号 / 密码。
; 首次启动会生成本机管理员与随机初始口令（见用户数据目录的 first-login.txt）；安装过程只负责程序与快捷方式。

!macro customInstall
  ; 清理旧品牌快捷方式，并移除另一安装上下文中的同名快捷方式，保证桌面/开始菜单只保留一个图标。
  ${If} $installMode == "CurrentUser"
    SetShellVarContext all
    Delete "$DESKTOP\千手 QianShou.lnk"
    Delete "$DESKTOP\旭栈 Dawnstack.lnk"
    Delete "$SMPROGRAMS\千手 QianShou.lnk"
    Delete "$SMPROGRAMS\旭栈 Dawnstack.lnk"
    SetShellVarContext current
  ${Else}
    SetShellVarContext current
    Delete "$DESKTOP\千手 QianShou.lnk"
    Delete "$DESKTOP\旭栈 Dawnstack.lnk"
    Delete "$SMPROGRAMS\千手 QianShou.lnk"
    Delete "$SMPROGRAMS\旭栈 Dawnstack.lnk"
    SetShellVarContext all
  ${EndIf}
  ; 当前上下文中保留安装器刚创建的「Dawnstack」快捷方式，仅删除旧品牌名称。
  Delete "$DESKTOP\千手 QianShou.lnk"
  Delete "$SMPROGRAMS\千手 QianShou.lnk"
!macroend

!endif
