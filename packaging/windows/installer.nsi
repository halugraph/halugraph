; installer.nsi — halugraph's Windows installer and uninstaller (spec §14.3). Per user, no administrator rights.
;
; Built by scripts/package.mjs (spec §14.9 step 7):
;   makensis -V2 -INPUTCHARSET UTF8 -DHLG_REQUIREMENTS=<requirements.nsh> -DHLG_PAYLOAD=<the staged Windows payload>
;            -DHLG_OUTFILE=<halugraph-<R>-windows-setup.exe> packaging/windows/installer.nsi
; requirements.nsh is rendered from requirements.nsh.in (render.mjs): the release, <P>, the texts, the rows and the
; links, every value an nsisString. The payload's desktop\ holds halugraph.exe, halugraph.ico, halugraph.cmd and
; halugraph (spec §14.9 step 4).
;
; Every check runs in halugraph.exe (extracted into $PLUGINSDIR): NSIS's strings hold 1024 characters, so it never
; handles the PATH or JSON itself (--check-deps, --path, --install-json, --lnk-target, --run-node).
;
; Options: /S silent; /D=<dir> sets <B> (refused into a non-empty folder without install.json: exit 2, nothing
; written); /TEST-ROOT=<dir> redirects the shortcuts (<dir>\Desktop, <dir>\StartMenu), the uninstall entry, the PATH
; and RunOnce keys (HKCU\Software\halugraph-test\<leaf of dir>\…) and <H> (<dir>\home) — install.json records the keys
; and <H>, the uninstaller takes /TEST-ROOT=<dir> again for the shortcut folders; /CHECKS=<file> runs the checks into
; <file> and exits with their code; /SOURCE=<url> replaces <P> in install.json.
; Optional define for the tests: HLG_NO_COMPRESS (stored, so the strings can be read in the file).

Unicode true
ManifestDPIAware true
RequestExecutionLevel user
!ifdef HLG_NO_COMPRESS
  SetCompress off
!else
  SetCompressor /SOLID lzma
!endif
SetDateSave off

!ifndef HLG_REQUIREMENTS
  !error "pass -DHLG_REQUIREMENTS=<requirements.nsh> (rendered from packaging/windows/requirements.nsh.in)"
!endif
!ifndef HLG_PAYLOAD
  !error "pass -DHLG_PAYLOAD=<the staged Windows payload folder>"
!endif
!ifndef HLG_OUTFILE
  !error "pass -DHLG_OUTFILE=<the installer to write>"
!endif
!include "${HLG_REQUIREMENTS}"

!include LogicLib.nsh
!include FileFunc.nsh
!include WordFunc.nsh
!include TextFunc.nsh
!include nsDialogs.nsh
!include WinMessages.nsh
!include MUI2.nsh

Name "halugraph"
OutFile "${HLG_OUTFILE}"
InstallDir "$LOCALAPPDATA\Programs\halugraph"
BrandingText "halugraph ${HLG_RELEASE}"
ShowInstDetails nevershow
ShowUninstDetails nevershow

!define MUI_ICON "${HLG_PAYLOAD}\desktop\halugraph.ico"
!define MUI_UNICON "${HLG_PAYLOAD}\desktop\halugraph.ico"

; ------------------------------------------------------------------------------------------------- state

Var TestRoot       ; /TEST-ROOT=<dir>, or ""
Var Source         ; <P> for install.json
Var Home           ; <H>
Var UninstallSub   ; the uninstall entry, an HKCU subkey
Var PathSub        ; the PATH key, an HKCU subkey
Var RunOnceSub     ; the RunOnce key, an HKCU subkey
Var StartMenuDir
Var DesktopDir
Var DesktopIcon    ; 1 / 0 (the needs page's checkbox)
Var NodeSt         ; ok / old / missing (from --check-deps)
Var NodeVer
Var GitSt
Var GitVer
Var PySt
Var PyVer
Var AgentSt
Var AgentVer

; the needs page's controls
Var Dlg
Var StNode
Var StGit
Var StPy
Var StAgent
Var LnNode
Var LnGit
Var LnPy
Var LnClaude
Var LnCodex
Var LnOpencode
Var CbIcon

; the uninstaller
Var UnExeWorks     ; 1 when halugraph.exe answered for install.json
Var UnHome
Var UnUninstallSub
Var UnPathSub
Var UnRunOnceSub
Var UnStartMenuDir
Var UnDesktopDir
Var UnSummary      ; the last page
Var UnCleanup      ; the cleanup script's lines for what was in use (relative to <B>)
Var UnHasHlg
Var UnVersionsLink ; 1 when <B>\versions is a junction or symlink: nothing in it is removed

; ------------------------------------------------------------------------------------------------- pages

!define MUI_WELCOMEPAGE_TITLE "halugraph ${HLG_RELEASE}"
!define MUI_WELCOMEPAGE_TEXT "${HLG_TEXT_installWelcome}"
!insertmacro MUI_PAGE_WELCOME
Page custom NeedsPage NeedsPageLeave
!insertmacro MUI_PAGE_INSTFILES
!define MUI_FINISHPAGE_TEXT "${HLG_TEXT_installPathNote}"
!define MUI_FINISHPAGE_RUN
!define MUI_FINISHPAGE_RUN_TEXT "${HLG_TEXT_installOpenNow}"
!define MUI_FINISHPAGE_RUN_FUNCTION OpenNow
!define MUI_PAGE_CUSTOMFUNCTION_SHOW FinishShow
!insertmacro MUI_PAGE_FINISH

!define MUI_UNCONFIRMPAGE_TEXT_TOP "${HLG_TEXT_uninstallConfirmWindows}"
!insertmacro MUI_UNPAGE_CONFIRM
!insertmacro MUI_UNPAGE_INSTFILES
!define MUI_FINISHPAGE_TITLE "halugraph"
!define MUI_FINISHPAGE_TEXT "$UnSummary"
!define MUI_FINISHPAGE_TEXT_LARGE
!insertmacro MUI_UNPAGE_FINISH

!insertmacro MUI_LANGUAGE "English"

; ------------------------------------------------------------------------------------------------- helpers

; $R0 = path, out $R1 = 1 when it is absolute (X:\… or \\…)
!macro IsAbsolute
  StrCpy $R1 0
  StrCpy $R8 $R0 1 1
  StrCpy $R9 $R0 1 2
  ${If} $R8 == ":"
  ${AndIf} $R9 == "\"
    StrCpy $R1 1
  ${EndIf}
  StrCpy $R8 $R0 2
  ${If} $R8 == "\\"
    StrCpy $R1 1
  ${EndIf}
!macroend

; a path without trailing backslashes (a drive root keeps none either: "C:")
!macro TrimSlashes VAR
  ${Do}
    StrCpy $R8 ${VAR} 1 -1
    ${If} $R8 != "\"
    ${AndIf} $R8 != "/"
      ${Break}
    ${EndIf}
    StrCpy ${VAR} ${VAR} -1
  ${Loop}
!macroend

; Rename SRC DST, tried again every 250 ms for up to 30 s: Windows refuses to rename a folder while any file in it is
; open, and a scanner (Defender) holds files just written for a moment (as the Node side's renameRetrying). The error
; flag is set when it still failed: set again on giving up, since the loop's own ${Errors} test (IfErrors) clears it.
; Uses $R9 (saved).
!macro RenameRetrying SRC DST
  Push $R9
  StrCpy $R9 0
  ${Do}
    ClearErrors
    Rename "${SRC}" "${DST}"
    ${IfNot} ${Errors}
      ${Break}
    ${EndIf}
    IntOp $R9 $R9 + 1
    ${If} $R9 >= 120
      SetErrors
      ${Break}
    ${EndIf}
    Sleep 250
  ${Loop}
  Pop $R9
!macroend

; ${TEXT} with every "<NAME>" replaced by VALUE, into VAR
!macro Fill VAR TEXT NAME VALUE
  ${WordReplace} "${TEXT}" "${NAME}" "${VALUE}" "+" ${VAR}
!macroend

; ------------------------------------------------------------------------------------------------- the installer

Function .onInit
  SetShellVarContext current
  ${GetParameters} $R0
  ClearErrors
  ${GetOptions} $R0 "/TEST-ROOT=" $TestRoot
  ${If} ${Errors}
    StrCpy $TestRoot ""
  ${EndIf}
  ClearErrors
  ${GetOptions} $R0 "/SOURCE=" $Source
  ${If} ${Errors}
  ${OrIf} $Source == ""
    StrCpy $Source "${HLG_ORIGIN}"
  ${EndIf}
  !insertmacro TrimSlashes $Source

  ${If} $TestRoot != ""
    !insertmacro TrimSlashes $TestRoot
    ${GetFileName} $TestRoot $R1
    StrCpy $UninstallSub "Software\halugraph-test\$R1\Uninstall\halugraph"
    StrCpy $PathSub "Software\halugraph-test\$R1\Environment"
    StrCpy $RunOnceSub "Software\halugraph-test\$R1\RunOnce"
    StrCpy $StartMenuDir "$TestRoot\StartMenu"
    StrCpy $DesktopDir "$TestRoot\Desktop"
    StrCpy $Home "$TestRoot\home"
  ${Else}
    StrCpy $UninstallSub "Software\Microsoft\Windows\CurrentVersion\Uninstall\halugraph"
    StrCpy $PathSub "Environment"
    StrCpy $RunOnceSub "Software\Microsoft\Windows\CurrentVersion\RunOnce"
    StrCpy $StartMenuDir "$SMPROGRAMS"
    StrCpy $DesktopDir "$DESKTOP"
    ReadEnvStr $Home HALUGRAPH_HOME
    StrCpy $R0 $Home
    !insertmacro IsAbsolute
    ${If} $R1 != 1
      StrCpy $Home "$PROFILE\.halugraph"
    ${EndIf}
  ${EndIf}
  !insertmacro TrimSlashes $Home

  InitPluginsDir
  File "/oname=$PLUGINSDIR\halugraph.exe" "${HLG_PAYLOAD}\desktop\halugraph.exe"

  ; /CHECKS=<file>: the checks of the needs page, then exit with their code
  ${GetParameters} $R0
  ClearErrors
  ${GetOptions} $R0 "/CHECKS=" $R2
  ${IfNot} ${Errors}
    ExecWait '"$PLUGINSDIR\halugraph.exe" --check-deps "$R2"' $R3
    SetErrorLevel $R3
    Quit
  ${EndIf}

  Call CheckBase
  StrCpy $DesktopIcon 1
  StrCpy $NodeSt "unknown"
FunctionEnd

; <B> must be empty, missing or an earlier install (install.json); never a drive root, %USERPROFILE% or inside <H>
; ($R5 = 2: installBaseRefused) — else a non-empty folder without install.json is another program's ($R5 = 1:
; installForeign)
Function CheckBase
  StrCpy $R0 $INSTDIR
  !insertmacro TrimSlashes $R0
  StrCpy $R5 0
  StrLen $R1 $R0
  StrCpy $R2 $R0 1 1
  ${If} $R1 <= 2
  ${AndIf} $R2 == ":"
    StrCpy $R5 2
  ${EndIf}
  ; \\server\share with nothing below it
  StrCpy $R2 $R0 2
  ${If} $R2 == "\\"
    StrCpy $R3 $R0 "" 2
    ${WordFind} "$R3" "\" "#" $R4
    ${If} $R4 <= 2
      StrCpy $R5 2
    ${EndIf}
  ${EndIf}
  ${If} $R0 == $PROFILE
    StrCpy $R5 2
  ${EndIf}
  StrLen $R1 $Home
  IntOp $R1 $R1 + 1
  StrCpy $R2 $R0 $R1
  ${If} $R0 == $Home
  ${OrIf} $R2 == "$Home\"
    StrCpy $R5 2
  ${EndIf}
  ${If} $R5 == 0
  ${AndIfNot} ${FileExists} "$R0\install.json"
    FindFirst $R1 $R2 "$R0\*"
    ${DoWhile} $R2 != ""
      ${If} $R2 != "."
      ${AndIf} $R2 != ".."
        StrCpy $R5 1
        ${Break}
      ${EndIf}
      FindNext $R1 $R2
    ${Loop}
    FindClose $R1
  ${EndIf}
  ${If} $R5 == 2
    !insertmacro Fill $R3 "${HLG_TEXT_installBaseRefused}" "<B>" "$R0"
  ${ElseIf} $R5 == 1
    !insertmacro Fill $R3 "${HLG_TEXT_installForeign}" "<B>" "$R0"
  ${EndIf}
  ${If} $R5 != 0
    MessageBox MB_ICONSTOP|MB_OK "$R3" /SD IDOK
    SetErrorLevel 2
    Quit
  ${EndIf}
FunctionEnd

; --check-deps into $PLUGINSDIR\checks.txt, read into $NodeSt / $NodeVer …
Function RunChecks
  Delete "$PLUGINSDIR\checks.txt"
  StrCpy $NodeSt "missing"
  StrCpy $GitSt "missing"
  StrCpy $PySt "missing"
  StrCpy $AgentSt "missing"
  StrCpy $NodeVer ""
  StrCpy $GitVer ""
  StrCpy $PyVer ""
  StrCpy $AgentVer ""
  ExecWait '"$PLUGINSDIR\halugraph.exe" --check-deps "$PLUGINSDIR\checks.txt"' $R0
  ClearErrors
  FileOpen $R1 "$PLUGINSDIR\checks.txt" r
  ${IfNot} ${Errors}
    ${Do}
      ClearErrors
      FileRead $R1 $R2
      ${If} ${Errors}
        ${Break}
      ${EndIf}
      ${TrimNewLines} "$R2" $R2
      ${WordFind} "$R2" " " "+1" $R3
      ${WordFind} "$R2" " " "+2" $R4
      ${WordFind} "$R2" " " "E+2}" $R5
      ${If} ${Errors}
        StrCpy $R5 ""
      ${EndIf}
      ${If} $R3 == "node"
        StrCpy $NodeSt $R4
        StrCpy $NodeVer $R5
      ${ElseIf} $R3 == "git"
        StrCpy $GitSt $R4
        StrCpy $GitVer $R5
      ${ElseIf} $R3 == "python"
        StrCpy $PySt $R4
        StrCpy $PyVer $R5
      ${ElseIf} $R3 == "agent"
        StrCpy $AgentSt $R4
        StrCpy $AgentVer $R5
      ${EndIf}
    ${Loop}
    FileClose $R1
  ${EndIf}
FunctionEnd

; $R0 = status, $R1 = version → $R2 = the row's words
Function RowWords
  ${If} $R0 == "ok"
    StrCpy $R2 "found $R1"
  ${ElseIf} $R0 == "old"
    StrCpy $R2 "too old ($R1)"
  ${Else}
    StrCpy $R2 "missing"
  ${EndIf}
FunctionEnd

!macro ShowRow STATUSCTL LINKCTL ST VER
  StrCpy $R0 ${ST}
  StrCpy $R1 ${VER}
  Call RowWords
  ${NSD_SetText} ${STATUSCTL} $R2
  ${If} ${ST} == "ok"
    ShowWindow ${LINKCTL} ${SW_HIDE}
  ${Else}
    ShowWindow ${LINKCTL} ${SW_SHOW}
  ${EndIf}
!macroend

Function ShowRows
  !insertmacro ShowRow $StNode $LnNode $NodeSt $NodeVer
  !insertmacro ShowRow $StGit $LnGit $GitSt $GitVer
  !insertmacro ShowRow $StPy $LnPy $PySt $PyVer
  StrCpy $R0 $AgentSt
  StrCpy $R1 $AgentVer
  Call RowWords
  ${NSD_SetText} $StAgent $R2
  ${If} $AgentSt == "ok"
    ShowWindow $LnClaude ${SW_HIDE}
    ShowWindow $LnCodex ${SW_HIDE}
    ShowWindow $LnOpencode ${SW_HIDE}
  ${Else}
    ShowWindow $LnClaude ${SW_SHOW}
    ShowWindow $LnCodex ${SW_SHOW}
    ShowWindow $LnOpencode ${SW_SHOW}
  ${EndIf}
FunctionEnd

!macro Row Y LABEL STATUSCTL
  ${NSD_CreateLabel} 0 ${Y} 46% 12u "${LABEL}"
  Pop $R9
  ${NSD_CreateLabel} 47% ${Y} 25% 12u ""
  Pop ${STATUSCTL}
!macroend

!macro Link X Y W NAME LINKCTL FUNC
  !insertmacro Fill $R8 "${HLG_TEXT_getLink}" "<name>" "${NAME}"
  ${NSD_CreateLink} ${X} ${Y} ${W} 12u "$R8"
  Pop ${LINKCTL}
  ${NSD_OnClick} ${LINKCTL} ${FUNC}
!macroend

Function NeedsPage
  !insertmacro MUI_HEADER_TEXT "halugraph ${HLG_RELEASE}" "${HLG_TEXT_installNeedsHeading}"
  Call RunChecks
  nsDialogs::Create 1018
  Pop $Dlg
  ${If} $Dlg == error
    Abort
  ${EndIf}
  !insertmacro Row 0u "${HLG_ROW_node_LABEL}" $StNode
  !insertmacro Link 73% 0u 27% "${HLG_NAME_node}" $LnNode OpenNode
  !insertmacro Row 16u "${HLG_ROW_git_LABEL}" $StGit
  !insertmacro Link 73% 16u 27% "${HLG_NAME_git}" $LnGit OpenGit
  !insertmacro Row 32u "${HLG_ROW_python_LABEL}" $StPy
  !insertmacro Link 73% 32u 27% "${HLG_NAME_python}" $LnPy OpenPython
  !insertmacro Row 48u "${HLG_ROW_agent_LABEL}" $StAgent
  !insertmacro Link 0 62u 33% "${HLG_NAME_claude}" $LnClaude OpenClaude
  !insertmacro Link 34% 62u 32% "${HLG_NAME_codex}" $LnCodex OpenCodex
  !insertmacro Link 67% 62u 33% "${HLG_NAME_opencode}" $LnOpencode OpenOpencode
  ${NSD_CreateButton} 0 80u 35% 14u "${HLG_TEXT_checkAgain}"
  Pop $R9
  ${NSD_OnClick} $R9 CheckAgain
  ${NSD_CreateLabel} 0 100u 100% 20u "${HLG_TEXT_installNeedsNote}"
  Pop $R9
  ${NSD_CreateCheckbox} 0 124u 100% 12u "${HLG_TEXT_installDesktopIcon}"
  Pop $CbIcon
  ${If} $DesktopIcon == 1
    ${NSD_Check} $CbIcon
  ${EndIf}
  Call ShowRows
  nsDialogs::Show
FunctionEnd

Function NeedsPageLeave
  ${NSD_GetState} $CbIcon $R0
  ${If} $R0 == ${BST_CHECKED}
    StrCpy $DesktopIcon 1
  ${Else}
    StrCpy $DesktopIcon 0
  ${EndIf}
FunctionEnd

Function CheckAgain
  Pop $R9
  Call RunChecks
  Call ShowRows
FunctionEnd

Function OpenNode
  Pop $R9
  ExecShell "open" "${HLG_LINK_node}"
FunctionEnd
Function OpenGit
  Pop $R9
  ExecShell "open" "${HLG_LINK_git}"
FunctionEnd
Function OpenPython
  Pop $R9
  ExecShell "open" "${HLG_LINK_python}"
FunctionEnd
Function OpenClaude
  Pop $R9
  ExecShell "open" "${HLG_LINK_claude}"
FunctionEnd
Function OpenCodex
  Pop $R9
  ExecShell "open" "${HLG_LINK_codex}"
FunctionEnd
Function OpenOpencode
  Pop $R9
  ExecShell "open" "${HLG_LINK_opencode}"
FunctionEnd

; the last page's checkbox is on only when Node.js was found
Function FinishShow
  ${If} $NodeSt != "ok"
    SendMessage $mui.FinishPage.Run ${BM_SETCHECK} ${BST_UNCHECKED} 0
  ${EndIf}
FunctionEnd

Function OpenNow
  Exec '"$INSTDIR\halugraph.exe"'
FunctionEnd

; a stable file from versions\<R>\desktop\: one that exists is deleted, or renamed aside to <name>.old-<n> when it is
; in use (a running halugraph.exe can be renamed but not overwritten), then copied
!macro Stable SRC DST
  Push "${SRC}"
  Push "${DST}"
  Call CopyStable
!macroend

Function CopyStable
  Pop $R2
  Pop $R1
  ${If} ${FileExists} "$INSTDIR\$R2"
    Delete "$INSTDIR\$R2"
    ${If} ${FileExists} "$INSTDIR\$R2"
      StrCpy $R3 1
      ${DoWhile} ${FileExists} "$INSTDIR\$R2.old-$R3"
        IntOp $R3 $R3 + 1
      ${Loop}
      Rename "$INSTDIR\$R2" "$INSTDIR\$R2.old-$R3"
    ${EndIf}
  ${EndIf}
  ClearErrors
  CopyFiles /SILENT "$INSTDIR\versions\${HLG_RELEASE}\desktop\$R1" "$INSTDIR\$R2"
  ${If} ${Errors}
    DetailPrint "halugraph: cannot write $INSTDIR\$R2"
    SetErrorLevel 2
    Abort
  ${EndIf}
FunctionEnd

; halugraph.exe --install-json <B>\install.json set …; stops the install when it fails
!macro SetJson ARGS
  ExecWait `"$PLUGINSDIR\halugraph.exe" --install-json "$INSTDIR\install.json" set ${ARGS}` $R0
  ${If} $R0 != 0
    DetailPrint "halugraph: cannot write $INSTDIR\install.json"
    SetErrorLevel 2
    Abort
  ${EndIf}
!macroend

Section "halugraph"
  SetShellVarContext current

  ; the payload into versions\<R>\ — through a .partial folder, and not again when that release is there (it may be
  ; running: Windows keeps its .node files locked)
  ${IfNot} ${FileExists} "$INSTDIR\versions\${HLG_RELEASE}\bin\halugraph.js"
    RMDir /r "$INSTDIR\versions\.${HLG_RELEASE}.partial"
    SetOutPath "$INSTDIR\versions\.${HLG_RELEASE}.partial"
    File /r "${HLG_PAYLOAD}\*"
    SetOutPath "$INSTDIR"
    !insertmacro RenameRetrying "$INSTDIR\versions\.${HLG_RELEASE}.partial" "$INSTDIR\versions\${HLG_RELEASE}"
    ${If} ${Errors}
      DetailPrint "halugraph: cannot write $INSTDIR\versions\${HLG_RELEASE}"
      SetErrorLevel 2
      Abort
    ${EndIf}
  ${EndIf}
  SetOutPath "$INSTDIR"

  ; the stable files
  CreateDirectory "$INSTDIR\bin"
  !insertmacro Stable "halugraph.exe" "halugraph.exe"
  !insertmacro Stable "halugraph.ico" "halugraph.ico"
  !insertmacro Stable "halugraph.cmd" "bin\halugraph.cmd"
  !insertmacro Stable "halugraph" "bin\halugraph"
  WriteUninstaller "$INSTDIR\uninstall.exe"

  ; current: <R> + LF (delete, then rename a temp file)
  FileOpen $R0 "$INSTDIR\.current.partial" w
  FileWrite $R0 "${HLG_RELEASE}$\n"
  FileClose $R0
  Delete "$INSTDIR\current"
  !insertmacro RenameRetrying "$INSTDIR\.current.partial" "$INSTDIR\current"
  ${If} ${Errors}
    DetailPrint "halugraph: cannot write $INSTDIR\current"
    SetErrorLevel 2
    Abort
  ${EndIf}

  ; install.json through halugraph.exe (a re-install keeps autoUpdate and every key it does not set)
  ${If} ${FileExists} "$INSTDIR\install.json"
    !insertmacro SetJson `schema 1 source "$Source" installer setup.exe home "$Home"`
  ${Else}
    !insertmacro SetJson `schema 1 source "$Source" autoUpdate true installer setup.exe home "$Home"`
  ${EndIf}
  ${If} $DesktopIcon == 1
    !insertmacro SetJson `desktopIcon true uninstallKey "HKCU\$UninstallSub"`
  ${Else}
    !insertmacro SetJson `desktopIcon false uninstallKey "HKCU\$UninstallSub"`
  ${EndIf}
  !insertmacro SetJson `pathKey "HKCU\$PathSub" runOnceKey "HKCU\$RunOnceSub"`

  ; the shortcuts: target halugraph.exe, no arguments, working folder %USERPROFILE%, the icon
  SetOutPath "$PROFILE"
  CreateDirectory "$StartMenuDir"
  CreateShortcut "$StartMenuDir\halugraph.lnk" "$INSTDIR\halugraph.exe" "" "$INSTDIR\halugraph.ico" 0
  ${If} $DesktopIcon == 1
    CreateDirectory "$DesktopDir"
    CreateShortcut "$DesktopDir\halugraph.lnk" "$INSTDIR\halugraph.exe" "" "$INSTDIR\halugraph.ico" 0
  ${EndIf}
  SetOutPath "$INSTDIR"

  ; the PATH (no length limit in halugraph.exe)
  ExecWait '"$PLUGINSDIR\halugraph.exe" --path add "$INSTDIR\bin" --key "HKCU\$PathSub"' $R0
  ${If} $R0 != 0
    DetailPrint "halugraph: cannot add $INSTDIR\bin to the PATH"
  ${EndIf}

  ; the uninstall entry
  WriteRegStr HKCU "$UninstallSub" "DisplayName" "halugraph"
  WriteRegStr HKCU "$UninstallSub" "DisplayVersion" "${HLG_RELEASE}"
  WriteRegStr HKCU "$UninstallSub" "Publisher" "halugraph"
  WriteRegStr HKCU "$UninstallSub" "DisplayIcon" "$INSTDIR\halugraph.ico"
  WriteRegStr HKCU "$UninstallSub" "InstallLocation" "$INSTDIR"
  WriteRegStr HKCU "$UninstallSub" "UninstallString" '"$INSTDIR\uninstall.exe"'
  WriteRegStr HKCU "$UninstallSub" "QuietUninstallString" '"$INSTDIR\uninstall.exe" /S'
  WriteRegDWORD HKCU "$UninstallSub" "NoModify" 1
  WriteRegDWORD HKCU "$UninstallSub" "NoRepair" 1
  ${GetSize} "$INSTDIR" "/S=0K" $R0 $R1 $R2
  WriteRegDWORD HKCU "$UninstallSub" "EstimatedSize" $R0
  WriteRegStr HKCU "$UninstallSub" "URLInfoAbout" "$Source/_/download"
SectionEnd

; ------------------------------------------------------------------------------------------------- the uninstaller

; an install.json key through halugraph.exe: VAR = its value (exit 0), DEFAULT (exit 1: no such key), or
; $UnExeWorks = 0 (halugraph.exe did not run, or install.json is unusable: exit 2)
!macro UnGet KEY VAR DEFAULT
  StrCpy ${VAR} "${DEFAULT}"
  Delete "$PLUGINSDIR\value.txt"
  ClearErrors
  ExecWait '"$INSTDIR\halugraph.exe" --install-json "$INSTDIR\install.json" get ${KEY} "$PLUGINSDIR\value.txt"' $R1
  ${If} ${Errors}
    StrCpy $UnExeWorks 0
  ${ElseIf} $R1 == 0
    ClearErrors
    FileOpen $R2 "$PLUGINSDIR\value.txt" r
    ${If} ${Errors}
      StrCpy $UnExeWorks 0
    ${Else}
      FileReadUTF16LE $R2 ${VAR}
      FileClose $R2
    ${EndIf}
  ${ElseIf} $R1 != 1
    StrCpy $UnExeWorks 0
  ${EndIf}
!macroend

; an "HKCU\…" key → its subkey in VAR, or $UnExeWorks = 0 for anything else — an empty subkey too ("HKCU\" alone
; would be the whole hive)
!macro UnSubkey KEY VAR
  StrCpy $R1 ${KEY} 5
  ${If} $R1 == "HKCU\"
    StrCpy ${VAR} ${KEY} "" 5
  ${Else}
    StrCpy ${VAR} ""
  ${EndIf}
  ${If} ${VAR} == ""
    StrCpy $UnExeWorks 0
  ${EndIf}
!macroend

Function un.onInit
  SetShellVarContext current
  ; not from halugraph's own terminal: stopping halugraph would close it, and this uninstaller with it
  ReadEnvStr $R0 TERM_PROGRAM
  ${If} $R0 == "halugraph"
    MessageBox MB_ICONSTOP|MB_OK "${HLG_TEXT_uninstallInTerminal}" /SD IDOK
    SetErrorLevel 1
    Quit
  ${EndIf}
  InitPluginsDir

  ${GetParameters} $R0
  ClearErrors
  ${GetOptions} $R0 "/TEST-ROOT=" $R3
  ${If} ${Errors}
  ${OrIf} $R3 == ""
    StrCpy $UnStartMenuDir "$SMPROGRAMS"
    StrCpy $UnDesktopDir "$DESKTOP"
  ${Else}
    !insertmacro TrimSlashes $R3
    StrCpy $UnStartMenuDir "$R3\StartMenu"
    StrCpy $UnDesktopDir "$R3\Desktop"
  ${EndIf}

  ; what install.json says (a missing key means its default)
  StrCpy $UnExeWorks 1
  !insertmacro UnGet home $UnHome "$PROFILE\.halugraph"
  !insertmacro UnGet uninstallKey $R4 "HKCU\Software\Microsoft\Windows\CurrentVersion\Uninstall\halugraph"
  !insertmacro UnSubkey $R4 $UnUninstallSub
  !insertmacro UnGet pathKey $R4 "HKCU\Environment"
  !insertmacro UnSubkey $R4 $UnPathSub
  !insertmacro UnGet runOnceKey $R4 "HKCU\Software\Microsoft\Windows\CurrentVersion\RunOnce"
  !insertmacro UnSubkey $R4 $UnRunOnceSub
  StrCpy $R0 $UnHome
  !insertmacro IsAbsolute
  ${If} $R1 != 1
    StrCpy $UnExeWorks 0
  ${EndIf}
  !insertmacro TrimSlashes $UnHome
FunctionEnd

; a summary line for the last page (and the details)
!macro UnSay TEXT
  DetailPrint "${TEXT}"
  StrCpy $UnSummary "$UnSummary${TEXT}$\r$\n"
!macroend

; deletes <B>\REL; when it stays (in use), the cleanup script gets it
!macro UnDel REL
  Delete "$INSTDIR\${REL}"
  ${If} ${FileExists} "$INSTDIR\${REL}"
    StrCpy $UnCleanup `$UnCleanupdel /f /q "${REL}" 2>nul$\r$\n`
  ${EndIf}
!macroend

Function un.FoundHlg
  StrCpy $UnHasHlg 1
  Push "StopLocate"
FunctionEnd

; $R0 = a name; $R1 = 1 when it is a release name (RELEASE_NAME_RE: [0-9A-Za-z][0-9A-Za-z.+-]{0,63}; NSIS's == ignores
; case, so the lower-case letters stand for both). Uses $R2-$R9.
Function un.IsReleaseName
  StrCpy $R1 0
  StrLen $R2 $R0
  ${If} $R2 < 1
  ${OrIf} $R2 > 64
    Return
  ${EndIf}
  StrCpy $R3 0
  ${Do}
    StrCpy $R4 $R0 1 $R3
    StrCpy $R5 "0123456789abcdefghijklmnopqrstuvwxyz"
    ${If} $R3 > 0
      StrCpy $R5 "$R5.+-"
    ${EndIf}
    StrLen $R6 $R5
    StrCpy $R7 0
    StrCpy $R8 0
    ${Do}
      StrCpy $R9 $R5 1 $R7
      ${If} $R9 == $R4
        StrCpy $R8 1
        ${Break}
      ${EndIf}
      IntOp $R7 $R7 + 1
    ${LoopUntil} $R7 >= $R6
    ${If} $R8 == 0
      Return
    ${EndIf}
    IntOp $R3 $R3 + 1
  ${LoopUntil} $R3 >= $R2
  StrCpy $R1 1
FunctionEnd

Section "Uninstall"
  SetShellVarContext current
  StrCpy $UnSummary ""
  StrCpy $UnCleanup ""
  SetOutPath "$TEMP"

  ${If} $UnExeWorks == 1
    ; stop this install's servers: node <B>\versions\<current>\bin\halugraph.js stop --all --app-under <B>, 15 s,
    ; HALUGRAPH_HOME = install.json's home; servers from elsewhere keep running and are named
    ClearErrors
    FileOpen $R0 "$INSTDIR\current" r
    ${IfNot} ${Errors}
      FileRead $R0 $R1
      FileClose $R0
      ${TrimNewLines} "$R1" $R1
      ${If} ${FileExists} "$INSTDIR\versions\$R1\bin\halugraph.js"
        System::Call 'kernel32::SetEnvironmentVariable(t "HALUGRAPH_HOME", t "$UnHome")'
        Delete "$PLUGINSDIR\stop.txt"
        ExecWait '"$INSTDIR\halugraph.exe" --run-node --limit 15000 --out "$PLUGINSDIR\stop.txt" -- "$INSTDIR\versions\$R1\bin\halugraph.js" stop --all --app-under "$INSTDIR"' $R2
        ClearErrors
        FileOpen $R0 "$PLUGINSDIR\stop.txt" r
        ${IfNot} ${Errors}
          ${Do}
            ClearErrors
            FileReadUTF16LE $R0 $R3
            ${If} ${Errors}
              ${Break}
            ${EndIf}
            ${TrimNewLines} "$R3" $R3
            StrCpy $R4 $R3 24
            ${If} $R4 == "halugraph: left running "
              !insertmacro UnSay "$R3"
            ${EndIf}
          ${Loop}
          FileClose $R0
        ${EndIf}
      ${EndIf}
    ${EndIf}

    ; the PATH entry, the shortcuts that point at this halugraph.exe, the uninstall entry — that one only when it is
    ; this install's (install.json names the key; a damaged file must not make it delete another)
    ExecWait '"$INSTDIR\halugraph.exe" --path remove "$INSTDIR\bin" --key "HKCU\$UnPathSub"' $R0
    Push "$UnStartMenuDir\halugraph.lnk"
    Call un.RemoveShortcut
    Push "$UnDesktopDir\halugraph.lnk"
    Call un.RemoveShortcut
    ReadRegStr $R0 HKCU "$UnUninstallSub" "DisplayName"
    ReadRegStr $R1 HKCU "$UnUninstallSub" "InstallLocation"
    ${If} $R0 == "halugraph"
    ${AndIf} $R1 == "$INSTDIR"
      DeleteRegKey HKCU "$UnUninstallSub"
    ${Else}
      !insertmacro UnSay "kept the registry key HKCU\$UnUninstallSub: it is not this halugraph's uninstall entry"
    ${EndIf}
  ${Else}
    !insertmacro UnSay "Left in place (halugraph.exe could not read $INSTDIR\install.json): the PATH entry $INSTDIR\bin, the halugraph shortcuts in the Start menu and on the desktop, and the halugraph entry in Settings → Apps. Remove them by hand."
  ${EndIf}

  ; files: an allow list, never a tree it did not make
  Call un.RemoveVersionFolders
  !insertmacro UnDel "bin\halugraph.cmd"
  !insertmacro UnDel "bin\halugraph"
  !insertmacro UnDel "halugraph.exe"
  !insertmacro UnDel "halugraph.ico"
  !insertmacro UnDel "current"
  !insertmacro UnDel "install.json"
  !insertmacro UnDel "update-state.json"
  !insertmacro UnDel "update.lock"
  Push ""
  Call un.RemoveLeftovers
  Push "bin\"
  Call un.RemoveLeftovers
  Delete "$INSTDIR\uninstall.exe"
  ${If} $UnVersionsLink == 0
    RMDir "$INSTDIR\versions"
  ${EndIf}
  RMDir "$INSTDIR\bin"
  RMDir "$INSTDIR"

  ; inside <H>\desktop\: the logs and recent.json, then the folders when empty
  ${If} $UnExeWorks == 1
    Delete "$UnHome\desktop\logs\desktop-*.log"
    Delete "$UnHome\desktop\recent.json"
    RMDir "$UnHome\desktop\logs"
    RMDir "$UnHome\desktop"
  ${EndIf}

  ; files in use: a cleanup script at the next sign-in (RunOnce), deleting the same allow list — without a working
  ; halugraph.exe the RunOnce key is unknown (install.json names it): the last page names the script instead
  ${If} $UnCleanup != ""
    Call un.WriteCleanup
    ${If} $UnExeWorks == 1
      !insertmacro Fill $R0 "${HLG_TEXT_uninstallInUse}" "<path>" "$INSTDIR"
      !insertmacro UnSay "$R0"
    ${ElseIf} $R1 != ""
      !insertmacro UnSay "Some files were in use and stay: $INSTDIR. After you sign in again, run: $\"$R1$\" $\"$INSTDIR$\""
    ${EndIf}
  ${EndIf}
  !insertmacro UnSay "${HLG_TEXT_uninstallLeftovers}"
  !insertmacro UnSay "${HLG_TEXT_uninstallDone}"
SectionEnd

; the shortcut on the stack, deleted only when halugraph.exe --lnk-target names <B>\halugraph.exe (ignoring case)
Function un.RemoveShortcut
  Pop $R0
  ${If} ${FileExists} "$R0"
    Delete "$PLUGINSDIR\lnk.txt"
    ExecWait '"$INSTDIR\halugraph.exe" --lnk-target "$R0" --out "$PLUGINSDIR\lnk.txt"' $R1
    ${If} $R1 == 0
      ClearErrors
      FileOpen $R2 "$PLUGINSDIR\lnk.txt" r
      ${IfNot} ${Errors}
        FileReadUTF16LE $R2 $R3
        FileClose $R2
        ${If} $R3 == "$INSTDIR\halugraph.exe"
          Delete "$R0"
        ${EndIf}
      ${EndIf}
    ${EndIf}
  ${EndIf}
FunctionEnd

; each folder in versions\: a .<R>.partial leftover (by its name) or a version folder halugraph made (a release name
; holding bin\halugraph.js and dist\server\cli.mjs) is removed when no .hlg is below it (a project somebody saved there
; is kept and named); a .<R>.download file is deleted. Nothing when versions\ is a junction or symlink (moved to another
; disk and linked back: it holds only what the user put there), and never a link inside it.
Function un.RemoveVersionFolders
  StrCpy $UnVersionsLink 0
  System::Call 'kernel32::GetFileAttributesW(t "$INSTDIR\versions") i .R0'
  ${If} $R0 <> -1
    IntOp $R0 $R0 & 0x400
    ${If} $R0 <> 0
      StrCpy $UnVersionsLink 1
      !insertmacro UnSay "kept $INSTDIR\versions: it is a link - nothing in it was removed"
      Return
    ${EndIf}
  ${EndIf}
  ClearErrors
  FindFirst $R0 $R1 "$INSTDIR\versions\*"
  ${If} ${Errors}
    Return
  ${EndIf}
  ${DoWhile} $R1 != ""
    StrCpy $R2 "$INSTDIR\versions\$R1"
    StrCpy $R6 $R1 1
    StrCpy $R7 $R1 "" -8
    StrCpy $R8 $R1 "" -9
    Push $R0
    Push $R1
    ${If} $R1 == "."
    ${OrIf} $R1 == ".."
      StrCpy $R0 ""
    ${ElseIf} $R6 == "."
    ${AndIf} $R7 == ".partial"
      StrCpy $R0 $R1 -8 1
    ${ElseIf} $R6 == "."
    ${AndIf} $R8 == ".download"
      StrCpy $R0 $R1 -9 1
    ${Else}
      StrCpy $R0 $R1
    ${EndIf}
    Call un.IsReleaseName
    StrCpy $R5 $R1
    Pop $R1
    Pop $R0
    ; un.IsReleaseName used $R2-$R9: compute them again
    StrCpy $R2 "$INSTDIR\versions\$R1"
    StrCpy $R6 $R1 1
    StrCpy $R8 $R1 "" -9
    ${If} $R5 == 1
      System::Call 'kernel32::GetFileAttributesW(t "$R2") i .R7'
      IntOp $R7 $R7 & 0x400
      ${If} $R7 <> 0
        ; a junction or symlink: never followed
      ${ElseIf} ${FileExists} "$R2\*.*"
        StrCpy $R9 0
        ${If} $R6 == "."
          StrCpy $R9 1
        ${ElseIf} ${FileExists} "$R2\bin\halugraph.js"
        ${AndIf} ${FileExists} "$R2\dist\server\cli.mjs"
          StrCpy $R9 1
        ${EndIf}
        ${If} $R9 == 0
          !insertmacro UnSay "kept $R2: it is not halugraph's"
        ${Else}
          StrCpy $UnHasHlg 0
          ${Locate} "$R2" "/L=FD /M=.hlg /G=1" "un.FoundHlg"
          ${If} $UnHasHlg == 1
            !insertmacro Fill $R3 "${HLG_TEXT_uninstallKeptProject}" "<path>" "$R2"
            !insertmacro UnSay "$R3"
          ${Else}
            RMDir /r "$R2"
            ${If} ${FileExists} "$R2\*.*"
              StrCpy $UnCleanup `$UnCleanupdir /s /b /a "versions\$R1\.hlg" >nul 2>nul || rmdir /s /q "versions\$R1"$\r$\n`
            ${EndIf}
          ${EndIf}
        ${EndIf}
      ${ElseIf} $R8 == ".download"
        Delete "$R2"
        ${If} ${FileExists} "$R2"
          StrCpy $UnCleanup `$UnCleanupdel /f /q "versions\$R1" 2>nul$\r$\n`
        ${EndIf}
      ${EndIf}
    ${EndIf}
    FindNext $R0 $R1
  ${Loop}
  FindClose $R0
FunctionEnd

; in <B>\<prefix on the stack>: every *.old-<n>, .*.partial and *.download leftover
Function un.RemoveLeftovers
  Pop $R4
  ClearErrors
  FindFirst $R0 $R1 "$INSTDIR\$R4*"
  ${If} ${Errors}
    Return
  ${EndIf}
  ${DoWhile} $R1 != ""
    StrCpy $R5 0
    ${WordFind} "$R1" ".old-" "E-1" $R2
    ${IfNot} ${Errors}
      IntOp $R3 $R2 + 0
      ${If} "$R3" == "$R2"
        StrCpy $R5 1
      ${EndIf}
    ${EndIf}
    StrCpy $R2 $R1 1
    StrCpy $R3 $R1 "" -8
    ${If} $R2 == "."
    ${AndIf} $R3 == ".partial"
      StrCpy $R5 1
    ${EndIf}
    StrCpy $R3 $R1 "" -9
    ${If} $R3 == ".download"
      StrCpy $R5 1
    ${EndIf}
    ${If} $R5 == 1
    ${AndIfNot} ${FileExists} "$INSTDIR\$R4$R1\*.*"
      Delete "$INSTDIR\$R4$R1"
      ${If} ${FileExists} "$INSTDIR\$R4$R1"
        StrCpy $UnCleanup `$UnCleanupdel /f /q "$R4$R1" 2>nul$\r$\n`
      ${EndIf}
    ${EndIf}
    FindNext $R0 $R1
  ${Loop}
  FindClose $R0
FunctionEnd

; %TEMP%\halugraph-cleanup-<n>.cmd (ASCII: names relative to <B>, which it gets as its argument) and the RunOnce value
; "%SystemRoot%\System32\cmd.exe" /d /c ""<file>" "<B>"" (kept under 260 characters, else left out) — the value only
; with a working halugraph.exe: otherwise install.json's runOnceKey is unknown, and its default is the real key even
; in a /TEST-ROOT run. $R1 = the script ("" when it could not be written).
Function un.WriteCleanup
  StrCpy $R0 1
  ${DoWhile} ${FileExists} "$TEMP\halugraph-cleanup-$R0.cmd"
    IntOp $R0 $R0 + 1
  ${Loop}
  StrCpy $R1 "$TEMP\halugraph-cleanup-$R0.cmd"
  ClearErrors
  FileOpen $R2 $R1 w
  ${If} ${Errors}
    StrCpy $R1 ""
    Return
  ${EndIf}
  FileWrite $R2 "@echo off$\r$\n"
  FileWrite $R2 "rem halugraph-cleanup: removes what the halugraph uninstaller could not remove because it was in use$\r$\n"
  FileWrite $R2 `if "%~1"=="" goto done$\r$\n`
  FileWrite $R2 `cd /d "%~1" || goto done$\r$\n`
  FileWrite $R2 $UnCleanup
  FileWrite $R2 `del /f /q "uninstall.exe" 2>nul$\r$\n`
  FileWrite $R2 `rmdir "versions" 2>nul$\r$\n`
  FileWrite $R2 `rmdir "bin" 2>nul$\r$\n`
  FileWrite $R2 `cd /d "%~dp0"$\r$\n`
  FileWrite $R2 `rmdir "%~1" 2>nul$\r$\n`
  FileWrite $R2 `:done$\r$\n`
  FileWrite $R2 `(goto) 2>nul & del "%~f0"$\r$\n`
  FileClose $R2
  StrCpy $R3 `"$WINDIR\System32\cmd.exe" /d /c ""$R1" "$INSTDIR""`
  StrLen $R4 $R3
  ${If} $UnExeWorks == 1
  ${AndIf} $R4 < 260
    WriteRegStr HKCU "$UnRunOnceSub" "halugraph-cleanup" $R3
  ${EndIf}
FunctionEnd
