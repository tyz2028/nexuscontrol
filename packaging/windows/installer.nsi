; NexusControl Windows 安装包（NSIS，由 CI 用 makensis 构建）
!include "MUI2.nsh"
!include "x64.nsh"

!ifndef VERSION
  !define VERSION "0.0.0"
!endif

Name "NexusControl ${VERSION}"
OutFile "nexuscontrol-${VERSION}-windows-x64-setup.exe"
InstallDir "$LOCALAPPDATA\NexusControl"
RequestExecutionLevel user
SetCompressor /SOLID lzma

!define MUI_ABORTWARNING
!insertmacro MUI_PAGE_WELCOME
!insertmacro MUI_PAGE_DIRECTORY
!insertmacro MUI_PAGE_INSTFILES
!insertmacro MUI_PAGE_FINISH
!insertmacro MUI_UNPAGE_CONFIRM
!insertmacro MUI_UNPAGE_INSTFILES
!insertmacro MUI_LANGUAGE "SimpChinese"
!insertmacro MUI_LANGUAGE "English"

Section "NexusControl" SecMain
  SetOutPath "$INSTDIR"
  File /r "windows-bundle\*.*"
  CreateDirectory "$SMPROGRAMS\NexusControl"
  CreateShortCut "$SMPROGRAMS\NexusControl\NexusControl.lnk" "$INSTDIR\nexuscontrol.cmd" "" "$INSTDIR\icon.ico"
  CreateShortCut "$DESKTOP\NexusControl.lnk" "$INSTDIR\nexuscontrol.cmd" "" "$INSTDIR\icon.ico"
  WriteUninstaller "$INSTDIR\uninstall.exe"
  WriteRegStr HKCU "Software\Microsoft\Windows\CurrentVersion\Uninstall\NexusControl" "DisplayName" "NexusControl ${VERSION}"
  WriteRegStr HKCU "Software\Microsoft\Windows\CurrentVersion\Uninstall\NexusControl" "DisplayVersion" "${VERSION}"
  WriteRegStr HKCU "Software\Microsoft\Windows\CurrentVersion\Uninstall\NexusControl" "Publisher" "tyz2028"
  WriteRegStr HKCU "Software\Microsoft\Windows\CurrentVersion\Uninstall\NexusControl" "UninstallString" '"$INSTDIR\uninstall.exe"'
  WriteRegStr HKCU "Software\Microsoft\Windows\CurrentVersion\Uninstall\NexusControl" "DisplayIcon" "$INSTDIR\icon.ico"
SectionEnd

Section "Uninstall"
  Delete "$DESKTOP\NexusControl.lnk"
  Delete "$SMPROGRAMS\NexusControl\NexusControl.lnk"
  RMDir "$SMPROGRAMS\NexusControl"
  RMDir /r "$INSTDIR\node_modules"
  RMDir /r "$INSTDIR\dist"
  RMDir /r "$INSTDIR\node"
  Delete "$INSTDIR\*.*"
  RMDir "$INSTDIR"
  DeleteRegKey HKCU "Software\Microsoft\Windows\CurrentVersion\Uninstall\NexusControl"
SectionEnd
